- (void)retainSpaceSelectionPage:(RadiusSettingsOnboardingPage*)page content:(RadiusNuxSpaceSetupContent*)content {
  if(![self.phase isEqual:@"import"]||!page.window||page.window!=self.panel)return;
  self.nuxSpaceSetupPage=page;self.nuxSpaceSetupContent=content;
  // Import helper targets are released after confirmation. Disable the rows
  // until the next phase replaces those targets with customization actions.
  for(NSControl* row in content.listScroll.documentView.subviews)
    if([row isKindOfClass:NSControl.class]){row.target=nil;row.action=nil;row.enabled=NO;}
  for(NSControl* control in page.footer.subviews)
    if([control isKindOfClass:NSControl.class]){control.target=nil;control.action=nil;control.enabled=NO;}
}
- (void)selectNuxAppearanceSpace:(NSButton*)sender {
  if([self.phase isEqual:@"appearance"]&&self.nuxColorDemo.onSelectWorkspace)
    self.nuxColorDemo.onSelectWorkspace(sender.identifier);
}
- (void)renderSettingsAppearanceScene {
  if(!self.nuxAccentHex.length)self.nuxAccentHex=NativeString(self.configuration[@"nuxColor"],@"#7DAFEF");
  NSDictionary* look=NativeDictionary(self.configuration[@"nuxLook"]) ?: RadiusDefaultLook(self.nuxAccentHex);
  NSDictionary* workspace=NativeDictionary(self.configuration[@"nuxWorkspace"]) ?: @{@"spaces":@[]};
  NSString* selected=NativeString(workspace[@"selectedSpaceID"],@"");
  // Source ids become committed Space ids after import. Preserve the viewed
  // Space only when its display name has one unambiguous committed match.
  if([self.phase isEqual:@"import"]&&self.nuxSpaceSetupContent){
    NSDictionary* previous=self.nuxSpaceSetupContent.preview.workspace;
    NSString* name=nil;
    for(NSDictionary* space in NativeArray(previous[@"spaces"]))
      if([space[@"id"]isEqual:previous[@"selectedSpaceID"]]&&[space[@"selected"]boolValue])name=space[@"name"];
    NSArray* matches=[NativeArray(workspace[@"spaces"]) filteredArrayUsingPredicate:[NSPredicate predicateWithBlock:^BOOL(NSDictionary* space,NSDictionary* bindings){return name.length&&[space[@"name"]isEqual:name];}]];
    if(matches.count==1){
      selected=matches.firstObject[@"id"];
      NSMutableDictionary* retained=[workspace mutableCopy];retained[@"selectedSpaceID"]=selected;workspace=retained;
      NSMutableDictionary* config=[self.configuration mutableCopy];config[@"nuxWorkspace"]=workspace;self.configuration=config;
    }
  }
  for(NSDictionary* space in NativeArray(workspace[@"spaces"]))if([space[@"id"] isEqual:selected]) {
    look=NativeDictionary(self.configuration[@"nuxSpaceLooks"][selected]) ?: NativeDictionary(space[@"look"]) ?: RadiusDefaultLook(NativeString(space[@"colorHex"],self.nuxAccentHex));
    self.nuxAccentHex=NativeString([NativeArray(look[@"colors"]) firstObject][@"hex"],@"#7DAFEF");break;
  }
  BOOL reuse=self.nuxSpaceSetupPage.superview&&self.nuxSpaceSetupContent.superview&&
    ([self.phase isEqual:@"import"]||[self.phase isEqual:@"appearance"]);
  RadiusSettingsOnboardingPage* page=reuse?self.nuxSpaceSetupPage:
    [self settingsPageForPhase:@"appearance" title:@"Make it yours." subtitle:@"Select a space to choose its colors." step:4];
  RadiusNuxSpaceSetupContent* content=reuse?self.nuxSpaceSetupContent:nil;
  if(reuse){
    [self invalidateTimers];self.phase=@"appearance";
    [self emitAnalyticsStepViewedIfNeeded:self.phase];
    [self updateWindowControlsForPhase:self.phase animated:NO];
    // Reparent the actual page, not a screenshot or a second browser. Its
    // native preview, sidebar, scroll position and tab artwork stay mounted.
    page.frame=self.currentSceneContainer.bounds;
    [self.currentSceneContainer addSubview:page];
    for(NSView* child in self.currentSceneContainer.subviews.copy)if(child!=page)[child removeFromSuperview];
    self.embeddedImportContentView=nil;self.embeddedImportForwardActionButton=nil;self.panel.delegate=self;
    page.titleLabel.stringValue=@"Make it yours.";
    page.subtitleLabel.stringValue=@"Select a space to choose its colors.";
    page.progress.step=4;page.progress.needsDisplay=YES;
    page.progress.accessibilityLabel=[NSString stringWithFormat:@"Setup step 5 of %lu",(unsigned long)page.progress.total];
    for(NSView* control in page.footer.subviews.copy)
      if([control isKindOfClass:RadiusSettingsNavigationButton.class])[control removeFromSuperview];
  }else{
    CGFloat width=MIN(1080,NSWidth(page.body.bounds)-48);
    CGFloat height=MAX(420,MIN(480,NSHeight(page.bodyScroll.bounds)-16));
    [page setDocumentHeight:height+16];
    content=[[RadiusNuxSpaceSetupContent alloc]initWithFrame:RadiusOnboardingCenteredBodyFrame(page,width,height)];
    content.autoresizingMask=NSViewMinXMargin|NSViewMaxXMargin;[page.body addSubview:content];
    content.listScroll=[[NSScrollView alloc]initWithFrame:NSZeroRect];
    content.listScroll.drawsBackground=NO;content.listScroll.hasVerticalScroller=YES;content.listScroll.autohidesScrollers=YES;
    [content addSubview:content.listScroll];
    content.listScroll.documentView=RadiusSettingsGroup(NSZeroRect,YES);
    content.listScroll.documentView.wantsLayer=YES;
    content.listScroll.documentView.layer.cornerRadius=RadiusSettingsGroupRadius;
    content.listScroll.documentView.layer.masksToBounds=YES;
    content.preview=[[RadiusNuxImportWorkspacePreview alloc]initWithFrame:NSZeroRect];[content addSubview:content.preview];
  }
  self.nuxSpaceSetupPage=page;self.nuxSpaceSetupContent=content;
  [content.editorGroup removeFromSuperview];
  self.nuxColorDemo=content.preview;
  self.nuxColorDemo.workspace=workspace;
  self.nuxColorDemo.accentColor=RadiusLookColor(self.nuxAccentHex);
  self.nuxColorDemo.spaceLook=look;
  CGFloat controlsWidth=MIN(320,MAX(288,NSWidth(content.bounds)*0.34));
  NSView* list=content.listScroll.documentView;
  // The preview footer is the sole Space selector during customization.
  for(NSView* row in list.subviews.copy)[row removeFromSuperview];
  NSString* errorText=NativeString(self.configuration[@"nuxColorError"],@"");
  RadiusSettingsGroupView* group=RadiusSettingsGroup(NSMakeRect(0,0,288,errorText.length?366:334),YES);[content addSubview:group];content.editorGroup=group;
  RadiusSettingsNuxColorEditorHost* host=[[RadiusSettingsNuxColorEditorHost alloc] initWithFrame:NSMakeRect(0,0,controlsWidth,334)];
  [group addSubview:host];
  [host.editor configureLook:look];
  // This is the full editor's real field, never a second subset of controls.
  self.nuxColorField=host.editor.field;
  __weak RadiusNuxWindowController* weakSelf=self;
  host.onLookPreview=^(NSDictionary* value){
    RadiusNuxWindowController* owner=weakSelf;if(!owner||![owner.phase isEqual:@"appearance"])return;
    NSMutableDictionary* configuration=[owner.configuration mutableCopy];configuration[@"nuxLook"]=value;owner.configuration=configuration;
    NSString* identity=NativeString(owner.nuxColorDemo.workspace[@"selectedSpaceID"],@"");
    if(identity.length){
      NSMutableDictionary* drafts=[NativeDictionary(configuration[@"nuxSpaceLooks"]) mutableCopy]?:[NSMutableDictionary dictionary];
      drafts[identity]=value;configuration[@"nuxSpaceLooks"]=drafts;
      NSMutableDictionary* current=[owner.nuxColorDemo.workspace mutableCopy];NSMutableArray* spaces=[NSMutableArray array];
      for(NSDictionary* space in NativeArray(current[@"spaces"])){
        NSMutableDictionary* updated=[space mutableCopy];
        if([space[@"id"] isEqual:identity]){updated[@"look"]=value;updated[@"colorHex"]=[NativeArray(value[@"colors"]) firstObject][@"hex"];}
        [spaces addObject:updated];
      }
      current[@"spaces"]=spaces;configuration[@"nuxWorkspace"]=current;owner.nuxColorDemo.workspace=current;
    }
    owner.configuration=configuration;
    owner.nuxAccentHex=NativeString([NativeArray(value[@"colors"]) firstObject][@"hex"],@"#7DAFEF");
    owner.nuxColorDemo.accentColor=RadiusLookColor(owner.nuxAccentHex);
    owner.nuxColorDemo.spaceLook=value;
  };
  __weak RadiusSettingsNuxColorEditorHost* weakHost=host;
  __weak RadiusSettingsOnboardingPage* weakPage=page;
  self.nuxColorDemo.onSelectWorkspace=^(NSString* identity){
    RadiusNuxWindowController* owner=weakSelf;RadiusSettingsNuxColorEditorHost* editorHost=weakHost;
    if(!owner||![owner.phase isEqual:@"appearance"]||!editorHost)return;
    for(NSDictionary* space in NativeArray(owner.nuxColorDemo.workspace[@"spaces"])){
      if(![space[@"id"] isEqual:identity])continue;
      NSDictionary* next=NativeDictionary(owner.configuration[@"nuxSpaceLooks"][identity]) ?: NativeDictionary(space[@"look"]) ?: RadiusDefaultLook(NativeString(space[@"colorHex"],@"#7DAFEF"));
      NSMutableDictionary* current=[owner.nuxColorDemo.workspace mutableCopy];current[@"selectedSpaceID"]=identity;
      NSMutableDictionary* config=[owner.configuration mutableCopy];config[@"nuxWorkspace"]=current;config[@"nuxLook"]=next;owner.configuration=config;
      owner.nuxAccentHex=NativeString([NativeArray(next[@"colors"]) firstObject][@"hex"],@"#7DAFEF");
      // Configuring the shared editor emits a preview; switching is not an edit.
      void (^preview)(NSDictionary*)=editorHost.onLookPreview;editorHost.onLookPreview=nil;
      [editorHost.editor configureLook:next];editorHost.onLookPreview=preview;
      owner.nuxColorDemo.workspace=current;owner.nuxColorDemo.accentColor=RadiusLookColor(owner.nuxAccentHex);owner.nuxColorDemo.spaceLook=next;
      weakPage.subtitleLabel.stringValue=[NSString stringWithFormat:@"Choose colors for %@.",NativeString(space[@"name"],@"this space")];
      break;
    }
  };
  self.nuxColorContinueButton=RadiusOnboardingAction(@"Continue",self,@selector(confirmNuxColor:),YES);
  NSTextField* error=RadiusOnboardingLabel(errorText,NSMakeRect(12,338,264,24),NO);error.hidden=!errorText.length;
  error.textColor=NSColor.systemRedColor;error.alignment=NSTextAlignmentCenter;[group addSubview:error];
  [page placePrimaryButton:self.nuxColorContinueButton secondaryButton:RadiusOnboardingAction(@"Not now",self,@selector(skipNuxColor:),NO)];
  [content showCustomizationAnimated:reuse];
  NSView* previous=nil;
  NSArray* spaceButtons=[self.nuxColorDemo.prototypeView accessibilityChildren];
  for(NSView* button in spaceButtons){if(previous)previous.nextKeyView=button;previous=button;}
  previous.nextKeyView=self.nuxColorField;
  [page.window makeFirstResponder:spaceButtons.firstObject?:self.nuxColorField];
  [self addBottomNavigationToScene:self.currentSceneContainer];
}
- (void)chooseNuxColor:(NSButton*)sender {
  // Compatibility selector; palette buttons belong to the shared editor.
  if(![self.phase isEqual:@"appearance"]||!sender.identifier.length||!self.nuxColorField.colors.count)return;
  self.nuxColorField.colors[0]=RadiusLookColor(sender.identifier);
  self.nuxColorField.points[0]=[NSValue valueWithPoint:RadiusLookPointForColor(self.nuxColorField.colors[0])];
  [self.nuxColorField changed];
}
- (void)confirmNuxColor:(id)sender {
  if(![self.phase isEqual:@"appearance"]||!self.nuxColorContinueButton.enabled)return;
  NSDictionary* look=NativeDictionary(self.configuration[@"nuxLook"]) ?: RadiusDefaultLook(self.nuxAccentHex);
  NSMutableDictionary* payload=[@{@"type":@"set-nux-color",@"color":self.nuxAccentHex?:@"#7DAFEF",@"look":look} mutableCopy];
  if([NativeArray(self.nuxColorDemo.workspace[@"spaces"]) count])payload[@"spaceLooks"]=NativeDictionary(self.configuration[@"nuxSpaceLooks"])?:@{};
  EmitNuxActionPayload(payload);
}
- (void)skipNuxColor:(id)sender {
  if(![self.phase isEqual:@"appearance"])return;
  EmitNuxAnalyticsInteraction(@"appearance_skipped", nil);
  [self emitPasswordSetupOperation:@"show"];
}
