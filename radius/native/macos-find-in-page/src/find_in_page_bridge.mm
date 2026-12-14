// Browser-shell native module: macOS find-in-page overlay.
//
// Shows a small native child panel over the requested content viewport. The
// renderer owns page search state and WebContents.findInPage; this bridge owns
// only the AppKit UI and emits query/navigation/close intents back to JS.

#import <AppKit/AppKit.h>
#import <QuartzCore/QuartzCore.h>

#include <node_api.h>
#include <memory>
#include <string>

namespace {

NSString* GetStringArgument(napi_env env, napi_value value) {
  size_t length = 0;
  if (napi_get_value_string_utf8(env, value, nullptr, 0, &length) != napi_ok) {
    return nil;
  }
  std::string buffer(length + 1, '\0');
  if (napi_get_value_string_utf8(env, value, buffer.data(), buffer.size(),
                                 &length) != napi_ok) {
    return nil;
  }
  return [[NSString alloc] initWithUTF8String:buffer.c_str()];
}

NSView* SourceViewFromHandleBuffer(napi_env env, napi_value value) {
  void* data = nullptr;
  size_t length = 0;
  if (napi_get_buffer_info(env, value, &data, &length) != napi_ok ||
      length < sizeof(NSView*)) {
    return nil;
  }
  void* raw = nullptr;
  memcpy(&raw, data, sizeof(raw));
  return (__bridge NSView*)raw;
}

NSDictionary* ParseJsonPayload(NSString* json) {
  if (json.length == 0) return nil;
  NSData* data = [json dataUsingEncoding:NSUTF8StringEncoding];
  if (!data) return nil;
  id object = [NSJSONSerialization JSONObjectWithData:data options:0 error:nil];
  return [object isKindOfClass:[NSDictionary class]] ? (NSDictionary*)object
                                                     : nil;
}

napi_value CreateBoolean(napi_env env, bool value) {
  napi_value result;
  napi_get_boolean(env, value, &result);
  return result;
}

NSRect ViewportRectFromPayload(NSDictionary* payload) {
  NSDictionary* rect = payload[@"viewportRect"];
  if (![rect isKindOfClass:[NSDictionary class]]) return NSZeroRect;
  return NSMakeRect([rect[@"x"] doubleValue], [rect[@"y"] doubleValue],
                    [rect[@"width"] doubleValue],
                    [rect[@"height"] doubleValue]);
}

NSAppearance* AppearanceForPayload(NSDictionary* payload) {
  id raw = payload[@"appearance"];
  if (![raw isKindOfClass:[NSString class]]) return nil;
  if (![(NSString*)raw isEqualToString:@"dark"] &&
      ![(NSString*)raw isEqualToString:@"light"]) {
    return nil;
  }
  if (@available(macOS 10.14, *)) {
    return [NSAppearance appearanceNamed:[(NSString*)raw isEqualToString:@"dark"]
                                         ? NSAppearanceNameDarkAqua
                                         : NSAppearanceNameAqua];
  }
  return nil;
}

BOOL AppearanceIsDark(NSAppearance* appearance) {
  if (!appearance) appearance = NSApp.effectiveAppearance;
  if (!appearance) return NO;
  if (@available(macOS 10.14, *)) {
    NSAppearanceName match = [appearance bestMatchFromAppearancesWithNames:@[
      NSAppearanceNameAqua,
      NSAppearanceNameDarkAqua,
    ]];
    return [match isEqualToString:NSAppearanceNameDarkAqua];
  }
  return NO;
}

NSColor* ColorRGB(CGFloat red, CGFloat green, CGFloat blue, CGFloat alpha = 1.0) {
  return [NSColor colorWithSRGBRed:red / 255.0
                             green:green / 255.0
                              blue:blue / 255.0
                             alpha:alpha];
}

BOOL ViewUsesDarkAppearance(NSView* view) {
  return AppearanceIsDark(view.effectiveAppearance ?: view.window.effectiveAppearance);
}

NSColor* PanelBackgroundColor(NSView* view) {
  return ViewUsesDarkAppearance(view) ? ColorRGB(31, 31, 34)
                                      : ColorRGB(247, 247, 248);
}

BOOL FindUsesIncreasedContrast(NSView* view) {
  // bestMatch folds accessibility appearances into Aqua/Dark Aqua on macOS.
  NSAppearanceName match = view.effectiveAppearance.name;
  return NSWorkspace.sharedWorkspace.accessibilityDisplayShouldIncreaseContrast ||
         [match isEqualToString:NSAppearanceNameAccessibilityHighContrastAqua] ||
         [match isEqualToString:NSAppearanceNameAccessibilityHighContrastDarkAqua];
}

NSColor* PrimaryTextColor(NSView* view) {
  return NSColor.labelColor;
}

NSColor* SecondaryTextColor(NSView* view) {
  return FindUsesIncreasedContrast(view) ? NSColor.labelColor : NSColor.secondaryLabelColor;
}

NSColor* ButtonIconColor(NSView* view, BOOL enabled) {
  if (ViewUsesDarkAppearance(view)) {
    return [NSColor.whiteColor colorWithAlphaComponent:(enabled ? 0.90 : 0.42)];
  }
  return [NSColor.blackColor colorWithAlphaComponent:(enabled ? 0.68 : 0.30)];
}

NSColor* ButtonHoverBackgroundColor(NSView* view) {
  return ViewUsesDarkAppearance(view) ? [NSColor.whiteColor colorWithAlphaComponent:0.12]
                                      : [NSColor.blackColor colorWithAlphaComponent:0.07];
}

NSString* StringFromPayload(NSDictionary* payload, NSString* key,
                            NSString* fallback) {
  id value = payload[key];
  return [value isKindOfClass:[NSString class]] ? (NSString*)value : fallback;
}

NSInteger IntegerFromPayload(NSDictionary* payload, NSString* key,
                             NSInteger fallback) {
  id value = payload[key];
  return [value respondsToSelector:@selector(integerValue)]
             ? [value integerValue]
             : fallback;
}

NSString* SerializeEvent(NSString* sessionId, NSString* action, NSString* value) {
  NSMutableDictionary* dict = [NSMutableDictionary dictionary];
  dict[@"sessionId"] = sessionId ?: @"";
  dict[@"action"] = action ?: @"close";
  if (value) dict[@"value"] = value;
  NSData* data = [NSJSONSerialization dataWithJSONObject:dict
                                                 options:0
                                                   error:nil];
  if (!data) return @"{\"action\":\"close\",\"sessionId\":\"\"}";
  return [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding];
}

}  // namespace

@interface BSFindInPagePanel : NSPanel
@end

@implementation BSFindInPagePanel
- (instancetype)initWithContentRect:(NSRect)rect styleMask:(NSWindowStyleMask)style
                            backing:(NSBackingStoreType)backing
                              defer:(BOOL)flag {
  self = [super initWithContentRect:rect styleMask:style backing:backing defer:flag];
  if (self) self.hasShadow = NO;
  return self;
}
- (BOOL)canBecomeKeyWindow {
  return YES;
}
- (BOOL)canBecomeMainWindow {
  return NO;
}
@end

@interface BSFindInPageTextFieldCell : NSTextFieldCell
@end

@implementation BSFindInPageTextFieldCell
- (NSRect)drawingRectForBounds:(NSRect)bounds {
  NSRect rect = [super drawingRectForBounds:bounds];
  NSAttributedString* measurement = nil;
  if (self.attributedStringValue.length > 0) {
    measurement = self.attributedStringValue;
  } else if (self.placeholderAttributedString.length > 0) {
    measurement = self.placeholderAttributedString;
  } else {
    measurement = [[NSAttributedString alloc]
        initWithString:self.placeholderString.length > 0 ? self.placeholderString
                                                         : @"Mg"
            attributes:@{
              NSFontAttributeName : self.font ?: [NSFont systemFontOfSize:13.0],
            }];
  }

  CGFloat glyphHeight = ceil(measurement.size.height);
  CGFloat heightDelta = rect.size.height - glyphHeight;
  if (heightDelta > 0) {
    rect.origin.y += floor(heightDelta / 2.0);
    rect.size.height = glyphHeight;
  }
  return rect;
}

- (void)editWithFrame:(NSRect)rect
               inView:(NSView*)controlView
               editor:(NSText*)textObj
             delegate:(id)delegate
                event:(NSEvent*)event {
  [super editWithFrame:[self drawingRectForBounds:rect]
                inView:controlView
                editor:textObj
              delegate:delegate
                 event:event];
}

- (void)selectWithFrame:(NSRect)rect
                 inView:(NSView*)controlView
                 editor:(NSText*)textObj
               delegate:(id)delegate
                  start:(NSInteger)selStart
                 length:(NSInteger)selLength {
  [super selectWithFrame:[self drawingRectForBounds:rect]
                  inView:controlView
                  editor:textObj
                delegate:delegate
                   start:selStart
                  length:selLength];
}
@end

@interface BSFindInPageTextField : NSTextField
@property(nonatomic, copy) void (^onPrevious)(void);
@property(nonatomic, copy) void (^onNext)(void);
@property(nonatomic, copy) void (^onClose)(void);
@end

@implementation BSFindInPageTextField
- (instancetype)initWithFrame:(NSRect)frameRect {
  self = [super initWithFrame:frameRect];
  if (!self) return nil;

  BSFindInPageTextFieldCell* cell =
      [[BSFindInPageTextFieldCell alloc] initTextCell:@""];
  cell.usesSingleLineMode = YES;
  cell.lineBreakMode = NSLineBreakByTruncatingTail;
  cell.scrollable = YES;
  cell.wraps = NO;
  cell.editable = YES;
  cell.selectable = YES;
  [self setCell:cell];
  self.editable = YES;
  self.selectable = YES;

  return self;
}

- (BOOL)performKeyEquivalent:(NSEvent*)event {
  NSEventModifierFlags flags = event.modifierFlags;
  if ((flags & NSEventModifierFlagCommand) &&
      !(flags & (NSEventModifierFlagControl | NSEventModifierFlagOption))) {
    NSString* key = event.charactersIgnoringModifiers.lowercaseString;
    if ([key isEqualToString:@"g"]) {
      if (flags & NSEventModifierFlagShift) {
        if (self.onPrevious) self.onPrevious();
      } else {
        if (self.onNext) self.onNext();
      }
      return YES;
    }
    if ([key isEqualToString:@"f"] && !(flags & NSEventModifierFlagShift)) {
      [self selectText:nil];
      return YES;
    }
  }
  // An input method owns Return and Esc while text is being composed
  // (Esc cancels the composition); don't treat them as find shortcuts.
  NSText* editor = self.currentEditor;
  if ([editor isKindOfClass:NSTextView.class] && [(NSTextView*)editor hasMarkedText]) {
    return [super performKeyEquivalent:event];
  }
  if (event.keyCode == 53) {
    if (self.onClose) self.onClose();
    return YES;
  }
  if (event.keyCode == 36 || event.keyCode == 76) {
    BOOL backwards = (event.modifierFlags & NSEventModifierFlagShift) != 0;
    if (backwards) {
      if (self.onPrevious) self.onPrevious();
    } else {
      if (self.onNext) self.onNext();
    }
    return YES;
  }
  return [super performKeyEquivalent:event];
}
@end

@interface BSFindInPageIconButton : NSButton
@property(nonatomic, assign) BOOL hovering;
@property(nonatomic, strong, nullable) NSTrackingArea* trackingArea;
- (void)updateVisualState;
@end

@implementation BSFindInPageIconButton
- (instancetype)initWithFrame:(NSRect)frameRect {
  self = [super initWithFrame:frameRect];
  if (!self) return nil;
  self.wantsLayer = YES;
  self.layer.cornerRadius = 5.0;
  self.layer.masksToBounds = YES;
  return self;
}

- (void)updateTrackingAreas {
  [super updateTrackingAreas];
  if (self.trackingArea) {
    [self removeTrackingArea:self.trackingArea];
  }
  self.trackingArea = [[NSTrackingArea alloc]
      initWithRect:self.bounds
           options:NSTrackingMouseEnteredAndExited | NSTrackingActiveAlways |
                   NSTrackingInVisibleRect
             owner:self
          userInfo:nil];
  [self addTrackingArea:self.trackingArea];
}

- (void)mouseEntered:(NSEvent*)event {
  self.hovering = YES;
  [self updateVisualState];
}

- (void)mouseExited:(NSEvent*)event {
  self.hovering = NO;
  [self updateVisualState];
}

- (void)setEnabled:(BOOL)enabled {
  [super setEnabled:enabled];
  [self updateVisualState];
}

- (void)viewDidChangeEffectiveAppearance {
  [super viewDidChangeEffectiveAppearance];
  [self updateVisualState];
}

- (void)updateVisualState {
  if (!self.enabled) {
    self.layer.backgroundColor = NSColor.clearColor.CGColor;
    self.contentTintColor = ButtonIconColor(self, NO);
    return;
  }
  self.contentTintColor = ButtonIconColor(self, YES);
  self.layer.backgroundColor =
      self.hovering ? ButtonHoverBackgroundColor(self).CGColor
                    : NSColor.clearColor.CGColor;
}
@end

@interface BSFindInPageView : NSView <NSTextFieldDelegate>
@property(nonatomic, copy) NSString* sessionId;
@property(nonatomic, copy) void (^onEvent)(NSString* action, NSString* value);
@property(nonatomic, strong) NSImageView* searchIconView;
@property(nonatomic, strong) BSFindInPageTextField* searchField;
@property(nonatomic, strong) NSTextField* countLabel;
@property(nonatomic, strong) BSFindInPageIconButton* previousButton;
@property(nonatomic, strong) BSFindInPageIconButton* nextButton;
@property(nonatomic, strong) BSFindInPageIconButton* closeButton;
@property(nonatomic, assign) BOOL suppressChangeEvent;
@property(nonatomic, assign) NSInteger matchCount;
@property(nonatomic, assign) NSInteger activeMatchOrdinal;
- (void)applyAppearanceColors;
- (void)applyAppearanceColorsWithIncreasedContrast:(BOOL)increasedContrast;
- (void)updateValue:(NSString*)value matchCount:(NSInteger)matchCount active:(NSInteger)active;
@end

@implementation BSFindInPageView

- (instancetype)initWithFrame:(NSRect)frameRect {
  self = [super initWithFrame:frameRect];
  if (!self) return nil;

  self.wantsLayer = YES;
  self.layer.cornerRadius = 8.0;
  self.layer.masksToBounds = YES;
  self.layer.backgroundColor = PanelBackgroundColor(self).CGColor;
  [NSWorkspace.sharedWorkspace.notificationCenter addObserver:self
                                                     selector:@selector(accessibilityDisplayOptionsChanged:)
                                                         name:NSWorkspaceAccessibilityDisplayOptionsDidChangeNotification
                                                       object:nil];

  _searchIconView = [[NSImageView alloc] initWithFrame:NSMakeRect(11, 8, 15, 15)];
  _searchIconView.imageScaling = NSImageScaleProportionallyDown;
  if (@available(macOS 11.0, *)) {
    NSImage* image = [NSImage imageWithSystemSymbolName:@"magnifyingglass"
                                accessibilityDescription:nil];
    NSImageSymbolConfiguration* config =
        [NSImageSymbolConfiguration configurationWithPointSize:13 weight:NSFontWeightRegular];
    _searchIconView.image = [image imageWithSymbolConfiguration:config];
    [_searchIconView.image setTemplate:YES];
  }
  _searchIconView.contentTintColor = SecondaryTextColor(self);
  [self addSubview:_searchIconView];

  _searchField = [[BSFindInPageTextField alloc] initWithFrame:NSMakeRect(32, 6, 232, 20)];
  _searchField.placeholderString = @"Find in page...";
  _searchField.font = [NSFont systemFontOfSize:13.0];
  _searchField.delegate = self;
  _searchField.bezeled = NO;
  _searchField.bordered = NO;
  _searchField.drawsBackground = NO;
  _searchField.focusRingType = NSFocusRingTypeNone;
  _searchField.continuous = YES;
  _searchField.textColor = PrimaryTextColor(self);
  [self addSubview:_searchField];

  __weak BSFindInPageView* weakSelf = self;
  _searchField.onPrevious = ^{
    BSFindInPageView* strongSelf = weakSelf;
    if (strongSelf.onEvent) strongSelf.onEvent(@"previous", strongSelf.searchField.stringValue ?: @"");
  };
  _searchField.onNext = ^{
    BSFindInPageView* strongSelf = weakSelf;
    if (strongSelf.onEvent) strongSelf.onEvent(@"next", strongSelf.searchField.stringValue ?: @"");
  };
  _searchField.onClose = ^{
    BSFindInPageView* strongSelf = weakSelf;
    if (strongSelf.onEvent) strongSelf.onEvent(@"close", nil);
  };

  _countLabel = [NSTextField labelWithString:@""];
  _countLabel.frame = NSMakeRect(166, 8, 42, 18);
  _countLabel.font = [NSFont monospacedDigitSystemFontOfSize:12.0 weight:NSFontWeightRegular];
  _countLabel.textColor = SecondaryTextColor(self);
  _countLabel.alignment = NSTextAlignmentRight;
  [self addSubview:_countLabel];

  _previousButton = [self makeImageButton:@"chevron.up" action:@selector(previous:)];
  _previousButton.frame = NSMakeRect(214, 4, 24, 24);
  _previousButton.hidden = YES;
  [self addSubview:_previousButton];

  _nextButton = [self makeImageButton:@"chevron.down" action:@selector(next:)];
  _nextButton.frame = NSMakeRect(240, 4, 24, 24);
  _nextButton.hidden = YES;
  [self addSubview:_nextButton];

  _closeButton = [self makeImageButton:@"xmark" action:@selector(close:)];
  _closeButton.frame = NSMakeRect(268, 4, 24, 24);
  [self addSubview:_closeButton];

  [self applyAppearanceColors];

  return self;
}

- (BOOL)isFlipped {
  return YES;
}

- (void)viewDidChangeEffectiveAppearance {
  [super viewDidChangeEffectiveAppearance];
  [self applyAppearanceColors];
}

- (void)viewDidMoveToWindow {
  [super viewDidMoveToWindow];
  [self applyAppearanceColors];
}

- (void)viewDidChangeBackingProperties {
  [super viewDidChangeBackingProperties];
  [self applyAppearanceColors];
}

- (void)accessibilityDisplayOptionsChanged:(NSNotification*)notification {
  [self applyAppearanceColors];
}

- (BSFindInPageIconButton*)makeImageButton:(NSString*)symbol action:(SEL)action {
  BSFindInPageIconButton* button = [[BSFindInPageIconButton alloc] initWithFrame:NSZeroRect];
  button.bezelStyle = NSBezelStyleRegularSquare;
  button.bordered = NO;
  button.target = self;
  button.action = action;
  button.imagePosition = NSImageOnly;
  button.contentTintColor = ButtonIconColor(button, YES);
  if (@available(macOS 11.0, *)) {
    NSImage* image = [NSImage imageWithSystemSymbolName:symbol
                                accessibilityDescription:nil];
    NSImageSymbolConfiguration* config =
        [NSImageSymbolConfiguration configurationWithPointSize:13 weight:NSFontWeightRegular];
    button.image = [image imageWithSymbolConfiguration:config];
    [button.image setTemplate:YES];
  }
  [button updateVisualState];
  return button;
}

- (void)applyAppearanceColors {
  [self applyAppearanceColorsWithIncreasedContrast:FindUsesIncreasedContrast(self)];
}

- (void)applyAppearanceColorsWithIncreasedContrast:(BOOL)increasedContrast {
  NSColor* edge = ViewUsesDarkAppearance(self) ? NSColor.whiteColor : NSColor.blackColor;
  NSColor* secondary = increasedContrast ? NSColor.labelColor : NSColor.secondaryLabelColor;
  self.layer.borderWidth = increasedContrast ? 1.0 : 1.0 / MAX(1.0, self.window ? self.window.backingScaleFactor : 2.0);
  self.layer.borderColor = [edge colorWithAlphaComponent:increasedContrast ? 0.55 : (ViewUsesDarkAppearance(self) ? 0.18 : 0.12)].CGColor;
  self.layer.backgroundColor = PanelBackgroundColor(self).CGColor;
  self.searchIconView.contentTintColor = secondary;
  self.searchField.textColor = PrimaryTextColor(self);
  self.searchField.placeholderAttributedString =
    [[NSAttributedString alloc] initWithString:@"Find in page..."
                                    attributes:@{
                                      NSForegroundColorAttributeName : secondary,
                                    }];
  self.countLabel.textColor = secondary;
  [self.previousButton updateVisualState];
  [self.nextButton updateVisualState];
  [self.closeButton updateVisualState];
}

- (void)controlTextDidChange:(NSNotification*)notification {
  if (self.suppressChangeEvent) return;
  [self updateValue:self.searchField.stringValue matchCount:-1 active:-1];
  if (self.onEvent) self.onEvent(@"query-changed", self.searchField.stringValue ?: @"");
}

- (void)previous:(id)sender {
  if (self.onEvent) self.onEvent(@"previous", self.searchField.stringValue ?: @"");
}

- (void)next:(id)sender {
  if (self.onEvent) self.onEvent(@"next", self.searchField.stringValue ?: @"");
}

- (void)close:(id)sender {
  if (self.onEvent) self.onEvent(@"close", nil);
}

- (void)updateValue:(NSString*)value matchCount:(NSInteger)matchCount active:(NSInteger)active {
  self.matchCount = matchCount;
  self.activeMatchOrdinal = active;
  self.suppressChangeEvent = YES;
  if (value && ![self.searchField.stringValue isEqualToString:value]) {
    self.searchField.stringValue = value;
  }
  self.suppressChangeEvent = NO;

  BOOL hasValue = self.searchField.stringValue.length > 0;
  BOOL hasKnownResult = self.matchCount >= 0 && self.activeMatchOrdinal >= 0;
  self.searchField.frame = hasValue ? NSMakeRect(32, 6, 128, 20)
                                    : NSMakeRect(32, 6, 232, 20);
  self.countLabel.hidden = !hasValue || !hasKnownResult;
  self.previousButton.hidden = !hasValue;
  self.nextButton.hidden = !hasValue;
  if (!hasValue || !hasKnownResult) {
    self.countLabel.stringValue = @"";
  } else if (self.matchCount > 0) {
    self.countLabel.stringValue =
        [NSString stringWithFormat:@"%ld/%ld",
                                   (long)self.activeMatchOrdinal,
                                   (long)self.matchCount];
  } else {
    self.countLabel.stringValue = @"0/0";
  }
  self.previousButton.enabled =
      hasValue && hasKnownResult && self.matchCount > 0;
  self.nextButton.enabled =
      hasValue && hasKnownResult && self.matchCount > 0;
}

@end

@interface BSFindInPageSession : NSObject
@property(nonatomic, copy) NSString* sessionId;
@property(nonatomic, weak) NSWindow* sourceWindow;
@property(nonatomic, weak) NSView* sourceView;
@property(nonatomic, strong) BSFindInPagePanel* panel;
@property(nonatomic, strong) BSFindInPageView* content;
@property(nonatomic, assign) napi_threadsafe_function tsfn;
@property(nonatomic, assign) BOOL closing;
@end

@implementation BSFindInPageSession
@end

NSMutableDictionary<NSString*, BSFindInPageSession*>* FindSessions() {
  static NSMutableDictionary<NSString*, BSFindInPageSession*>* sessions;
  static dispatch_once_t onceToken;
  dispatch_once(&onceToken, ^{
    sessions = [NSMutableDictionary dictionary];
  });
  return sessions;
}

namespace {

struct EventPayload {
  std::string json;
};

void TsfnInvokeJsCallback(napi_env env, napi_value js_callback, void* /*ctx*/,
                          void* data) {
  std::unique_ptr<EventPayload> payload(static_cast<EventPayload*>(data));
  if (!env || !js_callback) return;
  napi_value undefined;
  napi_get_undefined(env, &undefined);
  napi_value arg;
  napi_create_string_utf8(env, payload->json.c_str(), payload->json.size(), &arg);
  napi_call_function(env, undefined, js_callback, 1, &arg, nullptr);
}

NSRect PanelFrame(NSView* sourceView, NSRect viewportRect) {
  static constexpr CGFloat kPanelWidth = 300.0;
  static constexpr CGFloat kPanelHeight = 32.0;
  static constexpr CGFloat kInset = 12.0;

  CGFloat x = NSMaxX(viewportRect) - kPanelWidth - kInset;
  CGFloat yFromTop = viewportRect.origin.y + kInset;
  if (viewportRect.size.width < kPanelWidth + kInset * 2) {
    x = viewportRect.origin.x + kInset;
  }

  NSRect local = NSMakeRect(x, yFromTop, kPanelWidth, kPanelHeight);
  if (!sourceView.isFlipped) {
    local.origin.y = sourceView.bounds.size.height - yFromTop - kPanelHeight;
  }

  NSRect windowRect = [sourceView convertRect:local toView:nil];
  return [sourceView.window convertRectToScreen:windowRect];
}

NSRect ScaledPanelFrame(NSRect frame, CGFloat scale) {
  NSRect scaled = frame;
  CGFloat widthDelta = frame.size.width * (1.0 - scale);
  CGFloat heightDelta = frame.size.height * (1.0 - scale);
  scaled.origin.x += widthDelta / 2.0;
  scaled.origin.y += heightDelta / 2.0;
  scaled.size.width -= widthDelta;
  scaled.size.height -= heightDelta;
  return scaled;
}

void Emit(BSFindInPageSession* session, NSString* action, NSString* value) {
  if (!session || !session.tsfn) return;
  NSString* json = SerializeEvent(session.sessionId, action, value);
  auto* payload = new EventPayload{};
  payload->json = std::string([json UTF8String]);
  napi_acquire_threadsafe_function(session.tsfn);
  napi_call_threadsafe_function(session.tsfn, payload, napi_tsfn_blocking);
  napi_release_threadsafe_function(session.tsfn, napi_tsfn_release);
}

bool UpdateImpl(NSString* sessionId, NSDictionary* payload) {
  BSFindInPageSession* session = FindSessions()[sessionId];
  if (!session || !payload) return false;

  NSDictionary* viewport = payload[@"viewportRect"];
  if ([viewport isKindOfClass:[NSDictionary class]] && session.sourceView.window) {
    [session.panel setFrame:PanelFrame(session.sourceView, ViewportRectFromPayload(payload))
                    display:YES
                    animate:NO];
  }

  NSString* value = StringFromPayload(payload, @"value", nil);
  BOOL hasMatchCount = [payload[@"matchCount"] respondsToSelector:@selector(integerValue)];
  BOOL hasActiveMatch = [payload[@"activeMatchOrdinal"] respondsToSelector:@selector(integerValue)];
  NSInteger matchCount = hasMatchCount
      ? IntegerFromPayload(payload, @"matchCount", -1)
      : session.content.matchCount;
  NSInteger active = hasActiveMatch
      ? IntegerFromPayload(payload, @"activeMatchOrdinal", -1)
      : session.content.activeMatchOrdinal;
  if (value || hasMatchCount || hasActiveMatch) {
    [session.content updateValue:value ?: session.content.searchField.stringValue
                      matchCount:matchCount
                          active:active];
  }
  return true;
}

bool HideImpl(NSString* sessionId, bool animated = true) {
  BSFindInPageSession* session = FindSessions()[sessionId];
  if (!session) return false;

  // The panel becomes key so its text field can use AppKit's field editor.
  // Return key-window ownership immediately when closing; otherwise Electron
  // temporarily reports no focused BrowserWindow during the exit animation.
  if (session.panel.isKeyWindow && session.sourceWindow &&
      session.sourceWindow.isVisible && NSApp.isActive) {
    [session.sourceWindow makeKeyWindow];
  }

  void (^finish)(void) = ^{
    if (session.sourceWindow) {
      [session.sourceWindow removeChildWindow:session.panel];
    }
    [session.panel orderOut:nil];
    if (session.tsfn) {
      napi_release_threadsafe_function(session.tsfn, napi_tsfn_release);
      session.tsfn = nullptr;
    }
    if (FindSessions()[sessionId] == session) {
      [FindSessions() removeObjectForKey:sessionId];
    }
  };

  if (!animated || session.closing) {
    finish();
    return true;
  }

  session.closing = YES;
  NSRect finalFrame = session.panel.frame;
  NSRect exitFrame = ScaledPanelFrame(finalFrame, 0.96);
  [NSAnimationContext runAnimationGroup:^(NSAnimationContext* context) {
    context.duration = 0.12;
    context.timingFunction =
        [CAMediaTimingFunction functionWithName:kCAMediaTimingFunctionEaseIn];
    session.panel.animator.alphaValue = 0.0;
    [session.panel.animator setFrame:exitFrame display:YES];
  } completionHandler:finish];
  return true;
}

bool ShowImpl(NSString* sessionId, NSView* sourceView, NSDictionary* payload,
              napi_threadsafe_function tsfn) {
  if (!sessionId || sessionId.length == 0 || !sourceView || !sourceView.window ||
      !payload) {
    return false;
  }

  HideImpl(sessionId, false);

  NSRect viewportRect = ViewportRectFromPayload(payload);
  if (NSIsEmptyRect(viewportRect)) viewportRect = sourceView.bounds;

  BSFindInPageSession* session = [[BSFindInPageSession alloc] init];
  session.sessionId = sessionId;
  session.sourceWindow = sourceView.window;
  session.sourceView = sourceView;
  session.tsfn = tsfn;

  NSRect frame = PanelFrame(sourceView, viewportRect);
  NSRect initialFrame = ScaledPanelFrame(frame, 0.96);
  BSFindInPagePanel* panel =
      [[BSFindInPagePanel alloc] initWithContentRect:initialFrame
                                          styleMask:NSWindowStyleMaskBorderless
                                            backing:NSBackingStoreBuffered
                                              defer:NO];
  panel.releasedWhenClosed = NO;
  panel.opaque = NO;
  panel.backgroundColor = NSColor.clearColor;
  panel.alphaValue = 0.0;
  panel.level = sourceView.window.level + 1;
  panel.collectionBehavior = NSWindowCollectionBehaviorMoveToActiveSpace |
                             NSWindowCollectionBehaviorFullScreenAuxiliary;
  NSAppearance* appearance = AppearanceForPayload(payload);
  if (appearance) {
    panel.appearance = appearance;
  }

  BSFindInPageView* content =
      [[BSFindInPageView alloc] initWithFrame:NSMakeRect(0, 0, 300, 32)];
  if (appearance) {
    content.appearance = appearance;
  }
  [content applyAppearanceColors];
  content.sessionId = sessionId;
  session.content = content;
  session.panel = panel;

  __weak BSFindInPageSession* weakSession = session;
  content.onEvent = ^(NSString* action, NSString* value) {
    BSFindInPageSession* strongSession = weakSession;
    Emit(strongSession, action, value);
  };

  [content updateValue:StringFromPayload(payload, @"value", @"")
            matchCount:IntegerFromPayload(payload, @"matchCount", 0)
                active:IntegerFromPayload(payload, @"activeMatchOrdinal", 0)];
  panel.contentView = content;

  FindSessions()[sessionId] = session;
  [sourceView.window addChildWindow:panel ordered:NSWindowAbove];
  [panel makeKeyAndOrderFront:nil];
  [NSAnimationContext runAnimationGroup:^(NSAnimationContext* context) {
    context.duration = 0.16;
    context.timingFunction =
        [CAMediaTimingFunction functionWithName:kCAMediaTimingFunctionEaseOut];
    panel.animator.alphaValue = 1.0;
    [panel.animator setFrame:frame display:YES];
  } completionHandler:nil];
  [content.searchField becomeFirstResponder];
  return true;
}

napi_value ShowFindInPage(napi_env env, napi_callback_info info) {
  size_t argc = 4;
  napi_value args[4];
  napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  if (argc < 4) return CreateBoolean(env, false);

  NSString* sessionId = GetStringArgument(env, args[0]);
  NSView* sourceView = SourceViewFromHandleBuffer(env, args[1]);
  NSDictionary* payload = ParseJsonPayload(GetStringArgument(env, args[2]));

  napi_value resourceName;
  napi_create_string_utf8(env, "FindInPageEvent", NAPI_AUTO_LENGTH, &resourceName);
  napi_threadsafe_function tsfn = nullptr;
  if (napi_create_threadsafe_function(env, args[3], nullptr, resourceName, 0, 1,
                                      nullptr, nullptr, nullptr,
                                      TsfnInvokeJsCallback, &tsfn) != napi_ok) {
    return CreateBoolean(env, false);
  }

  bool ok = ShowImpl(sessionId, sourceView, payload, tsfn);
  if (!ok && tsfn) {
    napi_release_threadsafe_function(tsfn, napi_tsfn_release);
  }
  return CreateBoolean(env, ok);
}

napi_value UpdateFindInPage(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value args[2];
  napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  if (argc < 2) return CreateBoolean(env, false);
  return CreateBoolean(env, UpdateImpl(GetStringArgument(env, args[0]),
                                       ParseJsonPayload(GetStringArgument(env, args[1]))));
}

napi_value HideFindInPage(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value args[1];
  napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  if (argc < 1) return CreateBoolean(env, false);
  return CreateBoolean(env, HideImpl(GetStringArgument(env, args[0])));
}

napi_value Init(napi_env env, napi_value exports) {
  napi_property_descriptor descriptors[] = {
      {"showFindInPage", nullptr, ShowFindInPage, nullptr, nullptr, nullptr,
       napi_default, nullptr},
      {"updateFindInPage", nullptr, UpdateFindInPage, nullptr, nullptr, nullptr,
       napi_default, nullptr},
      {"hideFindInPage", nullptr, HideFindInPage, nullptr, nullptr, nullptr,
       napi_default, nullptr},
  };
  napi_define_properties(env, exports, 3, descriptors);
  return exports;
}

NAPI_MODULE(NODE_GYP_MODULE_NAME, Init)

}  // namespace
