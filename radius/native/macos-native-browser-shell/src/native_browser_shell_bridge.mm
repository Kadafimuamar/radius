#import <AppKit/AppKit.h>

#include <node_api.h>

#include <cstdlib>
#include <cstring>
#include <memory>
#include <string>
#include <unordered_map>

extern "C" {
using RadiusNativeTabsIntentCallback = void (*)(const char*, void*);
using RadiusNativeTabsGeometryCallback = void (*)(const char*, void*);

void* RadiusNativeTabsCreate(void* source_view,
  const char* state_json,
  RadiusNativeTabsIntentCallback callback,
  void* callback_context,
  RadiusNativeTabsGeometryCallback geometry_callback,
  void* geometry_callback_context);
void* RadiusNativeTabsCreateWithModelOwner(void* source_view,
  void* model_source_view,
  const char* state_json,
  RadiusNativeTabsIntentCallback callback,
  void* callback_context,
  RadiusNativeTabsGeometryCallback geometry_callback,
  void* geometry_callback_context);
bool RadiusNativeTabsUpdateV2(void* controller, const char* state_json);
bool RadiusNativeTabsIsLowGraphicsMode();
bool RadiusNativeTabsUpdatePanePreview(void* controller, const char* operation, const char* data_uri);
bool RadiusNativeTabsSetPaneColorCaptureAllowed(void* controller, bool allowed);
bool RadiusNativeTabsUpdateAppUpdate(void* controller, const char* presentation_json);
bool RadiusNativeTabsUpdateTearOutTarget(
  void* controller, const char* event_json);
char* RadiusNativeTabsCopyTearOutSource(
  void* controller, const char* operation_id, int64_t tab_id, const char* action, const char* return_from_rect_json);
bool RadiusNativeTabsOpenTabSearch(
  void* controller, bool allow_collapsed_sidebar_reveal);
bool RadiusNativeTabsRequestSidebarToggle(void* controller);
bool RadiusNativeTabsTransitionSpace(void* source, void* target, int32_t direction);
bool RadiusNativeTabsSetSpacePresented(void* controller, bool presented);
bool RadiusNativeTabsEnableViewportPresentation(void* controller, bool enabled);
bool RadiusNativeTabsAcknowledgeViewportPresentation(void* controller, int64_t sequence, int32_t tab_id);
bool RadiusNativeTabsRehost(void* controller, void* source_view);
bool RadiusNativeTabsPresentSpace(void* source, void* target, int32_t direction);
bool RadiusNativeTabsRequestSplitMenu(void* controller);
bool RadiusNativeTabsFocusAgentControls(void* controller, int64_t tab_id);
bool RadiusNativeTabsPerformTabDragForTest(void* controller,
  int64_t source_tab_id,
  int64_t target_tab_id,
  const char* target_position,
  double duration_milliseconds,
  int32_t sample_count);
bool RadiusNativeTabsPerformTabKeyPressForTest(void* controller,
  int64_t tab_id,
  const char* key);
bool RadiusNativeTabsPerformSplitResizeForTest(void* controller,
  const char* split_id,
  int32_t before_index,
  double delta);
bool RadiusNativeTabsPerformSplitPaneNavigationForTest(void* controller,
  int64_t tab_id,
  const char* action);
bool RadiusNativeTabsPerformSplitPaneOmniboxActivationForTest(
  void* controller, int64_t tab_id);
bool RadiusNativeTabsIsSplitPaneOmniboxActivationVisibleForTest(
  void* controller, int64_t tab_id);
bool RadiusNativeTabsPerformSplitPaneCloseSplitForTest(
  void* controller, int64_t tab_id);
bool RadiusNativeTabsAcknowledgeCommand(
  void* controller, const char* command_result_json);
void RadiusNativeTabsDestroy(void* controller);
bool RadiusNativeTabsShowOmnibox(void* controller,
  const char* request_json,
  RadiusNativeTabsIntentCallback resolve_callback,
  void* resolve_context,
  RadiusNativeTabsIntentCallback input_callback,
  void* input_context);
bool RadiusNativeTabsUpdateOmnibox(void* controller, const char* update_json);
bool RadiusNativeTabsHideOmnibox(void* controller, const char* prompt_id);
char* RadiusNativeTabsCopyOmniboxDiagnosticsForTest(void* controller);
char* RadiusNativeTabsCopyPinnedFaviconDiagnosticsForTest(void* controller);
char* RadiusNativeTabsCopyPerformanceTraceForTest(void* controller);
bool RadiusNativeTabsReplaceOmniboxTextForTest(
  void* controller, const char* prompt_id, const char* value);
bool RadiusNativeTabsShowBookmarkPopover(void* controller,
  const char* prompt_id,
  const char* request_json,
  RadiusNativeTabsIntentCallback resolve_callback,
  void* resolve_context);
bool RadiusNativeTabsHideBookmarkPopover(
  void* controller, const char* prompt_id);
char* RadiusNativeTabsShowSiteMenu(
  void* controller, const char* request_json);
bool RadiusNativeTabsShowPermissionPopover(void* controller,
  const char* prompt_id,
  const char* request_json,
  RadiusNativeTabsIntentCallback resolve_callback,
  void* resolve_context);
bool RadiusNativeTabsHidePermissionPopover(
  void* controller, const char* prompt_id);
bool RadiusNativeTabsShowFindInPage(void* controller,
  const char* session_id,
  const char* request_json,
  RadiusNativeTabsIntentCallback event_callback,
  void* event_context);
bool RadiusNativeTabsUpdateFindInPage(void* controller,
  const char* session_id,
  const char* update_json);
bool RadiusNativeTabsHideFindInPage(
  void* controller, const char* session_id);
bool RadiusNativeTabsShowDownloadsPopover(void* controller,
  const char* snapshot_json,
  RadiusNativeTabsIntentCallback action_callback,
  void* action_context);
bool RadiusNativeTabsUpdateDownloadsPopover(
  void* controller, const char* snapshot_json);
bool RadiusNativeTabsHideDownloadsPopover(void* controller);
bool RadiusNativeTabsIsDownloadsPopoverVisible(void* controller);
bool RadiusNativeTabsShowPasswordSavePrompt(void* controller,
  const char* prompt_id,
  const char* request_json,
  RadiusNativeTabsIntentCallback resolve_callback,
  void* resolve_context);
bool RadiusNativeTabsHidePasswordSavePrompt(
  void* controller, const char* prompt_id);
bool RadiusNativeTabsShowChooserDialog(void* controller,
  const char* prompt_id,
  const char* request_json,
  RadiusNativeTabsIntentCallback resolve_callback,
  void* resolve_context);
bool RadiusNativeTabsUpdateChooserDialog(void* controller,
  const char* prompt_id,
  const char* request_json);
bool RadiusNativeTabsHideChooserDialog(
  void* controller, const char* prompt_id);
bool RadiusNativeTabsShowAddProjectDialog(void* controller,
  const char* prompt_id,
  const char* request_json,
  RadiusNativeTabsIntentCallback event_callback,
  void* event_context);
bool RadiusNativeTabsUpdateAddProjectDialog(void* controller,
  const char* prompt_id,
  const char* request_json);
bool RadiusNativeTabsHideAddProjectDialog(
  void* controller, const char* prompt_id);
bool RadiusNativeTabsShowTabSearch(void* controller,
  const char* prompt_id,
  const char* request_json,
  RadiusNativeTabsIntentCallback resolve_callback,
  void* resolve_context,
  RadiusNativeTabsIntentCallback preview_callback,
  void* preview_context);
bool RadiusNativeTabsHideTabSearch(void* controller, const char* prompt_id);
char* RadiusNativeTabsShowContextMenu(
  void* controller, const char* request_json);
bool RadiusNativeTabsShowHoverCard(void* controller,
  const char* prompt_id,
  const char* request_json,
  RadiusNativeTabsIntentCallback event_callback,
  void* event_context);
bool RadiusNativeTabsUpdateHoverCard(void* controller,
  const char* prompt_id,
  const char* update_json);
bool RadiusNativeTabsHideHoverCard(void* controller, const char* prompt_id);
char* RadiusNativeTabsShowProfileMenu(
  void* controller, const char* request_json);
}

struct JSONPayload {
  std::string json;
};

struct ShellHandle {
  std::string shell_id;
  napi_threadsafe_function intent_tsfn = nullptr;
  napi_threadsafe_function geometry_tsfn = nullptr;
  napi_env geometry_env = nullptr;
  napi_ref geometry_callback = nullptr;
  bool capture_update_geometry = false;
  std::string update_geometry;
  napi_threadsafe_function omnibox_resolve_tsfn = nullptr;
  napi_threadsafe_function omnibox_input_tsfn = nullptr;
  std::string omnibox_prompt_id;
  napi_threadsafe_function bookmark_popover_resolve_tsfn = nullptr;
  std::string bookmark_popover_prompt_id;
  napi_threadsafe_function permission_popover_resolve_tsfn = nullptr;
  std::string permission_popover_prompt_id;
  napi_threadsafe_function find_in_page_event_tsfn = nullptr;
  std::string find_in_page_session_id;
  napi_threadsafe_function downloads_action_tsfn = nullptr;
  napi_threadsafe_function password_save_prompt_resolve_tsfn = nullptr;
  std::string password_save_prompt_id;
  napi_threadsafe_function chooser_dialog_resolve_tsfn = nullptr;
  std::string chooser_dialog_prompt_id;
  napi_threadsafe_function add_project_dialog_event_tsfn = nullptr;
  std::string add_project_dialog_prompt_id;
  napi_threadsafe_function tab_search_resolve_tsfn = nullptr;
  napi_threadsafe_function tab_search_preview_tsfn = nullptr;
  std::string tab_search_prompt_id;
  napi_threadsafe_function hover_card_event_tsfn = nullptr;
  std::string hover_card_prompt_id;
  void* swift_controller = nullptr;
};

std::unordered_map<std::string, std::unique_ptr<ShellHandle>>& Shells() {
  static std::unordered_map<std::string, std::unique_ptr<ShellHandle>> shells;
  return shells;
}

void* SourceViewFromHandleBuffer(napi_env env, napi_value value) {
  void* data = nullptr;
  size_t length = 0;
  if (napi_get_buffer_info(env, value, &data, &length) != napi_ok ||
      length < sizeof(void*)) {
    return nullptr;
  }
  void* raw = nullptr;
  memcpy(&raw, data, sizeof(raw));
  return raw;
}

std::string StringArgument(napi_env env, napi_value value) {
  size_t length = 0;
  if (napi_get_value_string_utf8(env, value, nullptr, 0, &length) != napi_ok) {
    return {};
  }
  std::string buffer(length + 1, '\0');
  if (napi_get_value_string_utf8(
        env, value, buffer.data(), buffer.size(), &length) != napi_ok) {
    return {};
  }
  buffer.resize(length);
  return buffer;
}

napi_value BooleanValue(napi_env env, bool value) {
  napi_value result;
  napi_get_boolean(env, value, &result);
  return result;
}

napi_value OwnedStringOrNullValue(napi_env env, char* value) {
  napi_value result;
  if (!value) {
    napi_get_null(env, &result);
    return result;
  }
  napi_status status = napi_create_string_utf8(
    env, value, std::strlen(value), &result);
  std::free(value);
  if (status != napi_ok) napi_get_null(env, &result);
  return result;
}

void InvokeJSONCallback(napi_env env,
  napi_value js_callback,
  void* /*context*/,
  void* data) {
  std::unique_ptr<JSONPayload> payload(static_cast<JSONPayload*>(data));
  if (!env || !js_callback || !payload) return;
  napi_value undefined;
  napi_get_undefined(env, &undefined);
  napi_value value;
  if (napi_create_string_utf8(env, payload->json.c_str(), payload->json.size(),
        &value) != napi_ok) {
    return;
  }
  napi_call_function(env, undefined, js_callback, 1, &value, nullptr);
}

void EmitSwiftIntent(const char* json, void* context) {
  auto* shell = static_cast<ShellHandle*>(context);
  if (!shell || !shell->intent_tsfn || !json) return;
  auto* payload = new JSONPayload{json};
  if (napi_acquire_threadsafe_function(shell->intent_tsfn) != napi_ok) {
    delete payload;
    return;
  }
  napi_status status = napi_call_threadsafe_function(
    shell->intent_tsfn, payload, napi_tsfn_nonblocking);
  napi_release_threadsafe_function(shell->intent_tsfn, napi_tsfn_release);
  if (status != napi_ok) delete payload;
}

void EmitSwiftGeometry(const char* json, void* context) {
  auto* shell = static_cast<ShellHandle*>(context);
  if (!shell || !shell->geometry_tsfn || !json) return;
  if (shell->capture_update_geometry) {
    shell->update_geometry = json;
    return;
  }
  auto* payload = new JSONPayload{json};
  if (napi_acquire_threadsafe_function(shell->geometry_tsfn) != napi_ok) {
    delete payload;
    return;
  }
  napi_status status = napi_call_threadsafe_function(
    shell->geometry_tsfn, payload, napi_tsfn_nonblocking);
  napi_release_threadsafe_function(shell->geometry_tsfn, napi_tsfn_release);
  if (status != napi_ok) delete payload;
}

void EmitSwiftOmniboxResolve(const char* json, void* context) {
  auto* shell = static_cast<ShellHandle*>(context);
  if (!shell || !shell->omnibox_resolve_tsfn || !json) return;
  auto* payload = new JSONPayload{json};
  if (napi_acquire_threadsafe_function(shell->omnibox_resolve_tsfn) != napi_ok) {
    delete payload;
    return;
  }
  napi_status status = napi_call_threadsafe_function(
    shell->omnibox_resolve_tsfn, payload, napi_tsfn_nonblocking);
  napi_release_threadsafe_function(
    shell->omnibox_resolve_tsfn, napi_tsfn_release);
  if (status != napi_ok) delete payload;
}

void EmitSwiftOmniboxInput(const char* json, void* context) {
  auto* shell = static_cast<ShellHandle*>(context);
  if (!shell || !shell->omnibox_input_tsfn || !json) return;
  auto* payload = new JSONPayload{json};
  if (napi_acquire_threadsafe_function(shell->omnibox_input_tsfn) != napi_ok) {
    delete payload;
    return;
  }
  napi_status status = napi_call_threadsafe_function(
    shell->omnibox_input_tsfn, payload, napi_tsfn_nonblocking);
  napi_release_threadsafe_function(shell->omnibox_input_tsfn, napi_tsfn_release);
  if (status != napi_ok) delete payload;
}

void ReleaseBookmarkPopoverCallbacks(ShellHandle* shell) {
  if (!shell) return;
  if (shell->bookmark_popover_resolve_tsfn) {
    napi_release_threadsafe_function(
      shell->bookmark_popover_resolve_tsfn, napi_tsfn_release);
    shell->bookmark_popover_resolve_tsfn = nullptr;
  }
  shell->bookmark_popover_prompt_id.clear();
}

void EmitSwiftBookmarkPopoverResolve(const char* json, void* context) {
  auto* shell = static_cast<ShellHandle*>(context);
  if (!shell || !shell->bookmark_popover_resolve_tsfn || !json) return;
  auto* payload = new JSONPayload{json};
  napi_threadsafe_function tsfn = shell->bookmark_popover_resolve_tsfn;
  if (napi_acquire_threadsafe_function(tsfn) != napi_ok) {
    delete payload;
    ReleaseBookmarkPopoverCallbacks(shell);
    return;
  }
  napi_status status =
    napi_call_threadsafe_function(tsfn, payload, napi_tsfn_nonblocking);
  napi_release_threadsafe_function(tsfn, napi_tsfn_release);
  if (status != napi_ok) delete payload;
  ReleaseBookmarkPopoverCallbacks(shell);
}

void ReleasePermissionPopoverCallbacks(ShellHandle* shell) {
  if (!shell) return;
  if (shell->permission_popover_resolve_tsfn) {
    napi_release_threadsafe_function(
      shell->permission_popover_resolve_tsfn, napi_tsfn_release);
    shell->permission_popover_resolve_tsfn = nullptr;
  }
  shell->permission_popover_prompt_id.clear();
}

void EmitSwiftPermissionPopoverResolve(const char* decision, void* context) {
  auto* shell = static_cast<ShellHandle*>(context);
  if (!shell || !shell->permission_popover_resolve_tsfn || !decision) return;
  auto* payload = new JSONPayload{decision};
  napi_threadsafe_function tsfn = shell->permission_popover_resolve_tsfn;
  if (napi_acquire_threadsafe_function(tsfn) != napi_ok) {
    delete payload;
    ReleasePermissionPopoverCallbacks(shell);
    return;
  }
  napi_status status =
    napi_call_threadsafe_function(tsfn, payload, napi_tsfn_nonblocking);
  napi_release_threadsafe_function(tsfn, napi_tsfn_release);
  if (status != napi_ok) delete payload;
  ReleasePermissionPopoverCallbacks(shell);
}

void ReleaseFindInPageCallbacks(ShellHandle* shell) {
  if (!shell) return;
  if (shell->find_in_page_event_tsfn) {
    napi_release_threadsafe_function(
      shell->find_in_page_event_tsfn, napi_tsfn_release);
    shell->find_in_page_event_tsfn = nullptr;
  }
  shell->find_in_page_session_id.clear();
}

void EmitSwiftFindInPageEvent(const char* json, void* context) {
  auto* shell = static_cast<ShellHandle*>(context);
  if (!shell || !shell->find_in_page_event_tsfn || !json) return;
  auto* payload = new JSONPayload{json};
  napi_threadsafe_function tsfn = shell->find_in_page_event_tsfn;
  if (napi_acquire_threadsafe_function(tsfn) != napi_ok) {
    delete payload;
    return;
  }
  napi_status status = napi_call_threadsafe_function(
    tsfn, payload, napi_tsfn_nonblocking);
  napi_release_threadsafe_function(tsfn, napi_tsfn_release);
  if (status != napi_ok) delete payload;
}

void ReleaseDownloadsCallbacks(ShellHandle* shell) {
  if (!shell) return;
  if (shell->downloads_action_tsfn) {
    napi_release_threadsafe_function(
      shell->downloads_action_tsfn, napi_tsfn_release);
    shell->downloads_action_tsfn = nullptr;
  }
}

void EmitSwiftDownloadsAction(const char* json, void* context) {
  auto* shell = static_cast<ShellHandle*>(context);
  if (!shell || !shell->downloads_action_tsfn || !json) return;
  auto* payload = new JSONPayload{json};
  napi_threadsafe_function tsfn = shell->downloads_action_tsfn;
  if (napi_acquire_threadsafe_function(tsfn) != napi_ok) {
    delete payload;
    return;
  }
  napi_status status = napi_call_threadsafe_function(
    tsfn, payload, napi_tsfn_nonblocking);
  napi_release_threadsafe_function(tsfn, napi_tsfn_release);
  if (status != napi_ok) delete payload;
}

void ReleasePasswordSavePromptCallbacks(ShellHandle* shell) {
  if (!shell) return;
  if (shell->password_save_prompt_resolve_tsfn) {
    napi_release_threadsafe_function(
      shell->password_save_prompt_resolve_tsfn, napi_tsfn_release);
    shell->password_save_prompt_resolve_tsfn = nullptr;
  }
  shell->password_save_prompt_id.clear();
}

void EmitSwiftPasswordSavePromptResolve(const char* decision, void* context) {
  auto* shell = static_cast<ShellHandle*>(context);
  if (!shell || !shell->password_save_prompt_resolve_tsfn || !decision) return;
  auto* payload = new JSONPayload{decision};
  napi_threadsafe_function tsfn = shell->password_save_prompt_resolve_tsfn;
  if (napi_acquire_threadsafe_function(tsfn) != napi_ok) {
    delete payload;
    ReleasePasswordSavePromptCallbacks(shell);
    return;
  }
  napi_status status = napi_call_threadsafe_function(
    tsfn, payload, napi_tsfn_nonblocking);
  napi_release_threadsafe_function(tsfn, napi_tsfn_release);
  if (status != napi_ok) delete payload;
  ReleasePasswordSavePromptCallbacks(shell);
}

void ReleaseChooserDialogCallbacks(ShellHandle* shell) {
  if (!shell) return;
  if (shell->chooser_dialog_resolve_tsfn) {
    napi_release_threadsafe_function(
      shell->chooser_dialog_resolve_tsfn, napi_tsfn_release);
    shell->chooser_dialog_resolve_tsfn = nullptr;
  }
  shell->chooser_dialog_prompt_id.clear();
}

void ReleaseAddProjectDialogCallbacks(ShellHandle* shell) {
  if (!shell) return;
  if (shell->add_project_dialog_event_tsfn) {
    napi_release_threadsafe_function(
      shell->add_project_dialog_event_tsfn, napi_tsfn_release);
    shell->add_project_dialog_event_tsfn = nullptr;
  }
  shell->add_project_dialog_prompt_id.clear();
}

// The card reports what the person does as it happens, so the callback is
// kept until the card is hidden: one event does not end it.
void EmitSwiftAddProjectDialogEvent(const char* json, void* context) {
  auto* shell = static_cast<ShellHandle*>(context);
  if (!shell || !shell->add_project_dialog_event_tsfn || !json) return;
  auto* payload = new JSONPayload{json};
  napi_threadsafe_function tsfn = shell->add_project_dialog_event_tsfn;
  if (napi_acquire_threadsafe_function(tsfn) != napi_ok) {
    delete payload;
    return;
  }
  napi_status status = napi_call_threadsafe_function(
    tsfn, payload, napi_tsfn_nonblocking);
  napi_release_threadsafe_function(tsfn, napi_tsfn_release);
  if (status != napi_ok) delete payload;
}

void EmitSwiftChooserDialogResolve(const char* json, void* context) {
  auto* shell = static_cast<ShellHandle*>(context);
  if (!shell || !shell->chooser_dialog_resolve_tsfn || !json) return;
  auto* payload = new JSONPayload{json};
  napi_threadsafe_function tsfn = shell->chooser_dialog_resolve_tsfn;
  if (napi_acquire_threadsafe_function(tsfn) != napi_ok) {
    delete payload;
    ReleaseChooserDialogCallbacks(shell);
    return;
  }
  napi_status status = napi_call_threadsafe_function(
    tsfn, payload, napi_tsfn_nonblocking);
  napi_release_threadsafe_function(tsfn, napi_tsfn_release);
  if (status != napi_ok) delete payload;
  ReleaseChooserDialogCallbacks(shell);
}

void ReleaseTabSearchCallbacks(ShellHandle* shell) {
  if (!shell) return;
  if (shell->tab_search_resolve_tsfn) {
    napi_release_threadsafe_function(
      shell->tab_search_resolve_tsfn, napi_tsfn_release);
    shell->tab_search_resolve_tsfn = nullptr;
  }
  if (shell->tab_search_preview_tsfn) {
    napi_release_threadsafe_function(
      shell->tab_search_preview_tsfn, napi_tsfn_release);
    shell->tab_search_preview_tsfn = nullptr;
  }
  shell->tab_search_prompt_id.clear();
}

void EmitSwiftTabSearchResolve(const char* json, void* context) {
  auto* shell = static_cast<ShellHandle*>(context);
  if (!shell || !shell->tab_search_resolve_tsfn || !json) return;
  auto* payload = new JSONPayload{json};
  napi_threadsafe_function tsfn = shell->tab_search_resolve_tsfn;
  if (napi_acquire_threadsafe_function(tsfn) != napi_ok) {
    delete payload;
    ReleaseTabSearchCallbacks(shell);
    return;
  }
  napi_status status =
    napi_call_threadsafe_function(tsfn, payload, napi_tsfn_nonblocking);
  napi_release_threadsafe_function(tsfn, napi_tsfn_release);
  if (status != napi_ok) delete payload;
  ReleaseTabSearchCallbacks(shell);
}

void EmitSwiftTabSearchPreview(const char* json, void* context) {
  auto* shell = static_cast<ShellHandle*>(context);
  if (!shell || !shell->tab_search_preview_tsfn || !json) return;
  auto* payload = new JSONPayload{json};
  if (napi_acquire_threadsafe_function(shell->tab_search_preview_tsfn) !=
      napi_ok) {
    delete payload;
    return;
  }
  napi_status status = napi_call_threadsafe_function(
    shell->tab_search_preview_tsfn, payload, napi_tsfn_nonblocking);
  napi_release_threadsafe_function(
    shell->tab_search_preview_tsfn, napi_tsfn_release);
  if (status != napi_ok) delete payload;
}

void ReleaseHoverCardCallbacks(ShellHandle* shell) {
  if (!shell) return;
  if (shell->hover_card_event_tsfn) {
    napi_release_threadsafe_function(
      shell->hover_card_event_tsfn, napi_tsfn_release);
    shell->hover_card_event_tsfn = nullptr;
  }
  shell->hover_card_prompt_id.clear();
}

void EmitSwiftHoverCardEvent(const char* json, void* context) {
  auto* shell = static_cast<ShellHandle*>(context);
  if (!shell || !shell->hover_card_event_tsfn || !json) return;
  auto* payload = new JSONPayload{json};
  napi_threadsafe_function tsfn = shell->hover_card_event_tsfn;
  if (napi_acquire_threadsafe_function(tsfn) != napi_ok) {
    delete payload;
    return;
  }
  napi_status status = napi_call_threadsafe_function(
    tsfn, payload, napi_tsfn_nonblocking);
  napi_release_threadsafe_function(tsfn, napi_tsfn_release);
  if (status != napi_ok) delete payload;
}

void ReleaseOmniboxCallbacks(ShellHandle* shell) {
  if (!shell) return;
  if (shell->omnibox_resolve_tsfn) {
    napi_release_threadsafe_function(
      shell->omnibox_resolve_tsfn, napi_tsfn_release);
    shell->omnibox_resolve_tsfn = nullptr;
  }
  if (shell->omnibox_input_tsfn) {
    napi_release_threadsafe_function(
      shell->omnibox_input_tsfn, napi_tsfn_release);
    shell->omnibox_input_tsfn = nullptr;
  }
  shell->omnibox_prompt_id.clear();
}

void DestroyShell(std::unique_ptr<ShellHandle> shell) {
  if (!shell) return;
  if (shell->swift_controller) {
    RadiusNativeTabsDestroy(shell->swift_controller);
    shell->swift_controller = nullptr;
  }
  if (shell->intent_tsfn) {
    napi_release_threadsafe_function(shell->intent_tsfn, napi_tsfn_release);
    shell->intent_tsfn = nullptr;
  }
  if (shell->geometry_tsfn) {
    napi_release_threadsafe_function(shell->geometry_tsfn, napi_tsfn_release);
    shell->geometry_tsfn = nullptr;
  }
  if (shell->geometry_callback) {
    napi_delete_reference(shell->geometry_env, shell->geometry_callback);
    shell->geometry_callback = nullptr;
  }
  ReleaseOmniboxCallbacks(shell.get());
  ReleaseBookmarkPopoverCallbacks(shell.get());
  ReleasePermissionPopoverCallbacks(shell.get());
  ReleaseFindInPageCallbacks(shell.get());
  ReleaseDownloadsCallbacks(shell.get());
  ReleasePasswordSavePromptCallbacks(shell.get());
  ReleaseChooserDialogCallbacks(shell.get());
  ReleaseAddProjectDialogCallbacks(shell.get());
  ReleaseTabSearchCallbacks(shell.get());
  ReleaseHoverCardCallbacks(shell.get());
}

napi_value ShowNativeBrowserShellImpl(napi_env env, napi_callback_info info,
                                    bool explicit_model_owner) {
  size_t argc = 6;
  napi_value args[6];
  napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  const size_t offset = explicit_model_owner ? 1 : 0;
  if (argc < 5 + offset) return BooleanValue(env, false);

  std::string shell_id = StringArgument(env, args[0]);
  void* source_view = SourceViewFromHandleBuffer(env, args[1]);
  void* model_source_view = explicit_model_owner
    ? SourceViewFromHandleBuffer(env, args[2]) : source_view;
  std::string payload_json = StringArgument(env, args[2 + offset]);
  if (shell_id.empty() || !source_view || !model_source_view || payload_json.empty()) {
    return BooleanValue(env, false);
  }

  napi_value resource_name;
  napi_create_string_utf8(env, "RadiusNativeBrowserShellIntent",
    NAPI_AUTO_LENGTH, &resource_name);
  napi_threadsafe_function tsfn = nullptr;
  if (napi_create_threadsafe_function(
        env, args[3 + offset], nullptr, resource_name, 0, 1, nullptr, nullptr, nullptr,
        &InvokeJSONCallback, &tsfn) != napi_ok) {
    return BooleanValue(env, false);
  }
  napi_unref_threadsafe_function(env, tsfn);

  napi_value geometry_resource_name;
  napi_create_string_utf8(env, "RadiusNativeBrowserShellGeometry",
    NAPI_AUTO_LENGTH, &geometry_resource_name);
  napi_threadsafe_function geometry_tsfn = nullptr;
  if (napi_create_threadsafe_function(
        env, args[4 + offset], nullptr, geometry_resource_name, 0, 1, nullptr, nullptr,
        nullptr, &InvokeJSONCallback, &geometry_tsfn) != napi_ok) {
    napi_release_threadsafe_function(tsfn, napi_tsfn_release);
    return BooleanValue(env, false);
  }
  napi_unref_threadsafe_function(env, geometry_tsfn);

  if (auto existing = Shells().find(shell_id); existing != Shells().end()) {
    auto old_shell = std::move(existing->second);
    Shells().erase(existing);
    DestroyShell(std::move(old_shell));
  }

  auto shell = std::make_unique<ShellHandle>();
  shell->shell_id = shell_id;
  shell->intent_tsfn = tsfn;
  shell->geometry_tsfn = geometry_tsfn;
  shell->geometry_env = env;
  if (napi_create_reference(env, args[4 + offset], 1, &shell->geometry_callback) != napi_ok) {
    DestroyShell(std::move(shell));
    return BooleanValue(env, false);
  }
  shell->swift_controller = RadiusNativeTabsCreateWithModelOwner(
    source_view, model_source_view, payload_json.c_str(), &EmitSwiftIntent, shell.get(),
    &EmitSwiftGeometry, shell.get());
  if (!shell->swift_controller) {
    DestroyShell(std::move(shell));
    return BooleanValue(env, false);
  }
  Shells()[shell_id] = std::move(shell);
  return BooleanValue(env, true);
}

napi_value ShowNativeBrowserShell(napi_env env, napi_callback_info info) {
  return ShowNativeBrowserShellImpl(env, info, false);
}

napi_value ShowNativeBrowserShellWithModelOwner(napi_env env, napi_callback_info info) {
  return ShowNativeBrowserShellImpl(env, info, true);
}

napi_value UpdateNativeBrowserShell(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value args[2];
  napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  if (argc < 2) return BooleanValue(env, false);
  std::string shell_id = StringArgument(env, args[0]);
  std::string payload_json = StringArgument(env, args[1]);
  auto found = Shells().find(shell_id);
  if (found == Shells().end() || !found->second->swift_controller) {
    return BooleanValue(env, false);
  }
  auto* shell = found->second.get();
  // This entry point already runs in Node's callback scope. Publish the pose
  // before returning to AppKit so Electron can join this native layer update
  // to Chromium's CA transaction. Native pointer-driven callbacks outside this
  // scope keep using the threadsafe queue. Never enter JS during Swift layout.
  shell->capture_update_geometry = shell->geometry_env == env && [NSThread isMainThread];
  shell->update_geometry.clear();
  const bool updated = RadiusNativeTabsUpdateV2(shell->swift_controller, payload_json.c_str());
  shell->capture_update_geometry = false;
  auto geometry = std::move(shell->update_geometry);
  napi_value callback;
  if (!geometry.empty() && napi_get_reference_value(env, shell->geometry_callback, &callback) == napi_ok) {
    InvokeJSONCallback(env, callback, nullptr, new JSONPayload{std::move(geometry)});
    // The callback may close the shell. Do not access it again here.
  }
  return BooleanValue(env, updated);
}

napi_value UpdateNativeBrowserShellAppUpdate(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value args[2];
  napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  if (argc < 2) return BooleanValue(env, false);
  const std::string shell_id = StringArgument(env, args[0]);
  const std::string payload_json = StringArgument(env, args[1]);
  auto found = Shells().find(shell_id);
  if (found == Shells().end() || !found->second->swift_controller) {
    return BooleanValue(env, false);
  }
  return BooleanValue(env, RadiusNativeTabsUpdateAppUpdate(
    found->second->swift_controller, payload_json.c_str()));
}

napi_value CopyNativeBrowserShellTearOutSource(napi_env env, napi_callback_info info) {
  size_t argc = 5;
  napi_value args[5];
  napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  if (argc < 4) return OwnedStringOrNullValue(env, nullptr);
  const std::string shell_id = StringArgument(env, args[0]);
  const std::string operation_id = StringArgument(env, args[1]);
  const std::string action = StringArgument(env, args[3]);
  const std::string return_rect = argc > 4 ? StringArgument(env, args[4]) : "";
  int64_t tab_id = 0;
  if (napi_get_value_int64(env, args[2], &tab_id) != napi_ok || tab_id <= 0)
    return OwnedStringOrNullValue(env, nullptr);
  auto found = Shells().find(shell_id);
  if (found == Shells().end() || !found->second->swift_controller)
    return OwnedStringOrNullValue(env, nullptr);
  return OwnedStringOrNullValue(env, RadiusNativeTabsCopyTearOutSource(
    found->second->swift_controller, operation_id.c_str(), tab_id, action.c_str(), return_rect.c_str()));
}

napi_value SetNativeBrowserShellPaneColorCaptureAllowed(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value args[2];
  napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  bool allowed = false;
  if (argc != 2 || napi_get_value_bool(env, args[1], &allowed) != napi_ok) return BooleanValue(env, false);
  auto found = Shells().find(StringArgument(env, args[0]));
  if (found == Shells().end() || !found->second->swift_controller) return BooleanValue(env, false);
  return BooleanValue(env, RadiusNativeTabsSetPaneColorCaptureAllowed(found->second->swift_controller, allowed));
}

napi_value UpdateNativeBrowserShellPanePreview(napi_env env, napi_callback_info info) {
  size_t argc = 3;
  napi_value args[3];
  napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  if (argc < 3) return BooleanValue(env, false);
  auto found = Shells().find(StringArgument(env, args[0]));
  if (found == Shells().end() || !found->second->swift_controller) return BooleanValue(env, false);
  const auto operation = StringArgument(env, args[1]);
  const auto image = StringArgument(env, args[2]);
  if (operation.size() > 128 || image.size() > 1048576) return BooleanValue(env, false);
  return BooleanValue(env, RadiusNativeTabsUpdatePanePreview(found->second->swift_controller,
      operation.c_str(), image.empty() ? nullptr : image.c_str()));
}

napi_value UpdateNativeBrowserShellTearOutTarget(
  napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value args[2];
  napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  if (argc < 2) return BooleanValue(env, false);
  std::string shell_id = StringArgument(env, args[0]);
  std::string event_json = StringArgument(env, args[1]);
  auto found = Shells().find(shell_id);
  if (found == Shells().end() || !found->second->swift_controller ||
      event_json.empty()) {
    return BooleanValue(env, false);
  }
  return BooleanValue(env, RadiusNativeTabsUpdateTearOutTarget(
                             found->second->swift_controller,
                             event_json.c_str()));
}

napi_value OpenNativeBrowserShellTabSearch(
  napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value args[2];
  napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  if (argc < 2) return BooleanValue(env, false);
  std::string shell_id = StringArgument(env, args[0]);
  bool allow_collapsed_sidebar_reveal = false;
  if (napi_get_value_bool(
        env, args[1], &allow_collapsed_sidebar_reveal) != napi_ok) {
    return BooleanValue(env, false);
  }
  auto found = Shells().find(shell_id);
  if (found == Shells().end() || !found->second->swift_controller) {
    return BooleanValue(env, false);
  }
  return BooleanValue(env, RadiusNativeTabsOpenTabSearch(
                             found->second->swift_controller,
                             allow_collapsed_sidebar_reveal));
}

napi_value RequestNativeBrowserShellSidebarToggle(
  napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value args[1];
  napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  if (argc < 1) return BooleanValue(env, false);
  std::string shell_id = StringArgument(env, args[0]);
  auto found = Shells().find(shell_id);
  if (found == Shells().end() || !found->second->swift_controller) {
    return BooleanValue(env, false);
  }
  return BooleanValue(env, RadiusNativeTabsRequestSidebarToggle(
                             found->second->swift_controller));
}

napi_value TransitionNativeBrowserShellSpace(napi_env env, napi_callback_info info) {
  size_t argc = 3;
  napi_value args[3];
  napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  if (argc < 3) return BooleanValue(env, false);
  auto source = Shells().find(StringArgument(env, args[0]));
  auto target = Shells().find(StringArgument(env, args[1]));
  int32_t direction = 0;
  if (napi_get_value_int32(env, args[2], &direction) != napi_ok ||
      (direction != -1 && direction != 1) || source == Shells().end() ||
      target == Shells().end() || !source->second->swift_controller ||
      !target->second->swift_controller) return BooleanValue(env, false);
  return BooleanValue(env, RadiusNativeTabsTransitionSpace(
    source->second->swift_controller, target->second->swift_controller, direction));
}

napi_value SetNativeBrowserShellSpacePresented(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value args[2];
  napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  bool presented = false;
  if (argc < 2 || napi_get_value_bool(env, args[1], &presented) != napi_ok)
    return BooleanValue(env, false);
  auto found = Shells().find(StringArgument(env, args[0]));
  if (found == Shells().end() || !found->second->swift_controller)
    return BooleanValue(env, false);
  return BooleanValue(env, RadiusNativeTabsSetSpacePresented(found->second->swift_controller, presented));
}

napi_value EnableNativeBrowserShellViewportPresentation(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value args[2];
  napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  bool enabled = false;
  if (argc < 2 || napi_get_value_bool(env, args[1], &enabled) != napi_ok)
    return BooleanValue(env, false);
  auto found = Shells().find(StringArgument(env, args[0]));
  if (found == Shells().end() || !found->second->swift_controller)
    return BooleanValue(env, false);
  return BooleanValue(env, RadiusNativeTabsEnableViewportPresentation(found->second->swift_controller, enabled));
}

napi_value AcknowledgeNativeBrowserShellViewportPresentation(napi_env env, napi_callback_info info) {
  size_t argc = 3;
  napi_value args[3];
  napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  int64_t sequence = -1;
  int32_t tab_id = -1;
  if (argc < 3 || napi_get_value_int64(env, args[1], &sequence) != napi_ok ||
      napi_get_value_int32(env, args[2], &tab_id) != napi_ok)
    return BooleanValue(env, false);
  auto found = Shells().find(StringArgument(env, args[0]));
  if (found == Shells().end() || !found->second->swift_controller)
    return BooleanValue(env, false);
  return BooleanValue(env, RadiusNativeTabsAcknowledgeViewportPresentation(
    found->second->swift_controller, sequence, tab_id));
}

napi_value RehostNativeBrowserShell(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value args[2];
  napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  if (argc < 2) return BooleanValue(env, false);
  auto found = Shells().find(StringArgument(env, args[0]));
  void* source_view = SourceViewFromHandleBuffer(env, args[1]);
  if (!source_view || found == Shells().end() || !found->second->swift_controller)
    return BooleanValue(env, false);
  return BooleanValue(env, RadiusNativeTabsRehost(found->second->swift_controller, source_view));
}

napi_value PresentNativeBrowserShellSpace(napi_env env, napi_callback_info info) {
  size_t argc = 3;
  napi_value args[3];
  napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  if (argc < 3) return BooleanValue(env, false);
  auto source = Shells().find(StringArgument(env, args[0]));
  auto target = Shells().find(StringArgument(env, args[1]));
  int32_t direction = 0;
  if (napi_get_value_int32(env, args[2], &direction) != napi_ok ||
      (direction != -1 && direction != 1) || source == Shells().end() ||
      target == Shells().end() || !source->second->swift_controller ||
      !target->second->swift_controller) return BooleanValue(env, false);
  return BooleanValue(env, RadiusNativeTabsPresentSpace(
    source->second->swift_controller, target->second->swift_controller, direction));
}

napi_value FocusNativeBrowserShellAgentControls(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value args[2];
  napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  int64_t tab_id = 0;
  if (argc < 2 || napi_get_value_int64(env, args[1], &tab_id) != napi_ok || tab_id <= 0)
    return BooleanValue(env, false);
  auto found = Shells().find(StringArgument(env, args[0]));
  if (found == Shells().end() || !found->second->swift_controller)
    return BooleanValue(env, false);
  return BooleanValue(env, RadiusNativeTabsFocusAgentControls(found->second->swift_controller, tab_id));
}

napi_value RequestNativeBrowserShellSplitMenu(
  napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value args[1];
  napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  if (argc < 1) return BooleanValue(env, false);
  std::string shell_id = StringArgument(env, args[0]);
  auto found = Shells().find(shell_id);
  if (found == Shells().end() || !found->second->swift_controller) {
    return BooleanValue(env, false);
  }
  return BooleanValue(env, RadiusNativeTabsRequestSplitMenu(
                             found->second->swift_controller));
}

napi_value PerformNativeBrowserShellTabDragForTest(
  napi_env env, napi_callback_info info) {
  size_t argc = 6;
  napi_value args[6];
  napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  if (argc < 6) return BooleanValue(env, false);
  std::string shell_id = StringArgument(env, args[0]);
  int64_t source_tab_id = 0;
  int64_t target_tab_id = 0;
  double duration_milliseconds = 0;
  int32_t sample_count = 0;
  std::string target_position = StringArgument(env, args[3]);
  if (napi_get_value_int64(env, args[1], &source_tab_id) != napi_ok ||
      napi_get_value_int64(env, args[2], &target_tab_id) != napi_ok ||
      napi_get_value_double(env, args[4], &duration_milliseconds) != napi_ok ||
      napi_get_value_int32(env, args[5], &sample_count) != napi_ok) {
    return BooleanValue(env, false);
  }
  auto found = Shells().find(shell_id);
  if (found == Shells().end() || !found->second->swift_controller ||
      target_position.empty()) {
    return BooleanValue(env, false);
  }
  return BooleanValue(env, RadiusNativeTabsPerformTabDragForTest(
    found->second->swift_controller,
    source_tab_id,
    target_tab_id,
    target_position.c_str(),
    duration_milliseconds,
      sample_count));
}

napi_value PerformNativeBrowserShellTabKeyPressForTest(
  napi_env env, napi_callback_info info) {
  size_t argc = 3;
  napi_value args[3];
  napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  if (argc < 3) return BooleanValue(env, false);
  std::string shell_id = StringArgument(env, args[0]);
  int64_t tab_id = 0;
  std::string key = StringArgument(env, args[2]);
  if (napi_get_value_int64(env, args[1], &tab_id) != napi_ok) {
    return BooleanValue(env, false);
  }
  auto found = Shells().find(shell_id);
  if (found == Shells().end() || !found->second->swift_controller || key.empty()) {
    return BooleanValue(env, false);
  }
  return BooleanValue(env, RadiusNativeTabsPerformTabKeyPressForTest(
    found->second->swift_controller,
    tab_id,
    key.c_str()));
}

napi_value PerformNativeBrowserShellSplitResizeForTest(
  napi_env env, napi_callback_info info) {
  size_t argc = 4;
  napi_value args[4];
  napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  if (argc < 4) return BooleanValue(env, false);
  std::string shell_id = StringArgument(env, args[0]);
  std::string split_id = StringArgument(env, args[1]);
  int32_t before_index = 0;
  double delta = 0;
  if (napi_get_value_int32(env, args[2], &before_index) != napi_ok ||
      napi_get_value_double(env, args[3], &delta) != napi_ok) {
    return BooleanValue(env, false);
  }
  auto found = Shells().find(shell_id);
  if (found == Shells().end() || !found->second->swift_controller ||
      split_id.empty()) {
    return BooleanValue(env, false);
  }
  return BooleanValue(env, RadiusNativeTabsPerformSplitResizeForTest(
    found->second->swift_controller,
    split_id.c_str(),
    before_index,
      delta));
}

napi_value PerformNativeBrowserShellSplitPaneNavigationForTest(
  napi_env env, napi_callback_info info) {
  size_t argc = 3;
  napi_value args[3];
  napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  if (argc < 3) return BooleanValue(env, false);
  std::string shell_id = StringArgument(env, args[0]);
  int64_t tab_id = 0;
  std::string action = StringArgument(env, args[2]);
  if (napi_get_value_int64(env, args[1], &tab_id) != napi_ok) {
    return BooleanValue(env, false);
  }
  auto found = Shells().find(shell_id);
  if (found == Shells().end() || !found->second->swift_controller ||
      action.empty()) {
    return BooleanValue(env, false);
  }
  return BooleanValue(env, RadiusNativeTabsPerformSplitPaneNavigationForTest(
    found->second->swift_controller,
    tab_id,
      action.c_str()));
}

napi_value PerformNativeBrowserShellSplitPaneOmniboxActivationForTest(
  napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value args[2];
  napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  if (argc < 2) return BooleanValue(env, false);
  std::string shell_id = StringArgument(env, args[0]);
  int64_t tab_id = 0;
  if (napi_get_value_int64(env, args[1], &tab_id) != napi_ok) {
    return BooleanValue(env, false);
  }
  auto found = Shells().find(shell_id);
  if (found == Shells().end() || !found->second->swift_controller) {
    return BooleanValue(env, false);
  }
  return BooleanValue(env, RadiusNativeTabsPerformSplitPaneOmniboxActivationForTest(
    found->second->swift_controller,
    tab_id));
}

napi_value IsNativeBrowserShellSplitPaneOmniboxActivationVisibleForTest(
  napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value args[2];
  napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  if (argc < 2) return BooleanValue(env, false);
  std::string shell_id = StringArgument(env, args[0]);
  int64_t tab_id = 0;
  if (napi_get_value_int64(env, args[1], &tab_id) != napi_ok) {
    return BooleanValue(env, false);
  }
  auto found = Shells().find(shell_id);
  if (found == Shells().end() || !found->second->swift_controller) {
    return BooleanValue(env, false);
  }
  return BooleanValue(env, RadiusNativeTabsIsSplitPaneOmniboxActivationVisibleForTest(
    found->second->swift_controller,
    tab_id));
}

napi_value PerformNativeBrowserShellSplitPaneCloseSplitForTest(
  napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value args[2];
  napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  if (argc < 2) return BooleanValue(env, false);
  std::string shell_id = StringArgument(env, args[0]);
  int64_t tab_id = 0;
  if (napi_get_value_int64(env, args[1], &tab_id) != napi_ok) {
    return BooleanValue(env, false);
  }
  auto found = Shells().find(shell_id);
  if (found == Shells().end() || !found->second->swift_controller) {
    return BooleanValue(env, false);
  }
  return BooleanValue(env, RadiusNativeTabsPerformSplitPaneCloseSplitForTest(
    found->second->swift_controller,
    tab_id));
}

napi_value HideNativeBrowserShell(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value args[1];
  napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  if (argc < 1) return BooleanValue(env, false);
  std::string shell_id = StringArgument(env, args[0]);
  auto found = Shells().find(shell_id);
  if (found == Shells().end()) return BooleanValue(env, false);
  auto shell = std::move(found->second);
  Shells().erase(found);
  DestroyShell(std::move(shell));
  return BooleanValue(env, true);
}

napi_value AcknowledgeNativeBrowserShellCommand(
  napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value args[2];
  napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  if (argc < 2) return BooleanValue(env, false);
  std::string shell_id = StringArgument(env, args[0]);
  std::string payload_json = StringArgument(env, args[1]);
  auto found = Shells().find(shell_id);
  if (found == Shells().end() || !found->second->swift_controller) {
    return BooleanValue(env, false);
  }
  return BooleanValue(env, RadiusNativeTabsAcknowledgeCommand(
                             found->second->swift_controller,
                             payload_json.c_str()));
}

napi_value ShowNativeBrowserShellOmnibox(napi_env env, napi_callback_info info) {
  size_t argc = 5;
  napi_value args[5];
  napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  if (argc < 5) return BooleanValue(env, false);
  std::string shell_id = StringArgument(env, args[0]);
  std::string prompt_id = StringArgument(env, args[1]);
  std::string payload_json = StringArgument(env, args[2]);
  auto found = Shells().find(shell_id);
  if (found == Shells().end() || !found->second->swift_controller ||
      prompt_id.empty() || payload_json.empty()) {
    return BooleanValue(env, false);
  }
  auto* shell = found->second.get();
  if (!shell->omnibox_prompt_id.empty()) {
    RadiusNativeTabsHideOmnibox(
      shell->swift_controller, shell->omnibox_prompt_id.c_str());
    ReleaseOmniboxCallbacks(shell);
  }

  napi_value resolve_resource_name;
  napi_create_string_utf8(env, "RadiusNativeShellOmniboxResolve",
    NAPI_AUTO_LENGTH, &resolve_resource_name);
  if (napi_create_threadsafe_function(
        env, args[3], nullptr, resolve_resource_name, 0, 1, nullptr, nullptr,
        nullptr, &InvokeJSONCallback, &shell->omnibox_resolve_tsfn) != napi_ok) {
    return BooleanValue(env, false);
  }
  napi_unref_threadsafe_function(env, shell->omnibox_resolve_tsfn);

  napi_value input_resource_name;
  napi_create_string_utf8(env, "RadiusNativeShellOmniboxInput",
    NAPI_AUTO_LENGTH, &input_resource_name);
  if (napi_create_threadsafe_function(
        env, args[4], nullptr, input_resource_name, 0, 1, nullptr, nullptr,
        nullptr, &InvokeJSONCallback, &shell->omnibox_input_tsfn) != napi_ok) {
    ReleaseOmniboxCallbacks(shell);
    return BooleanValue(env, false);
  }
  napi_unref_threadsafe_function(env, shell->omnibox_input_tsfn);

  bool shown = RadiusNativeTabsShowOmnibox(
    shell->swift_controller, payload_json.c_str(), &EmitSwiftOmniboxResolve,
    shell, &EmitSwiftOmniboxInput, shell);
  if (!shown) {
    ReleaseOmniboxCallbacks(shell);
    return BooleanValue(env, false);
  }
  shell->omnibox_prompt_id = prompt_id;
  return BooleanValue(env, true);
}

napi_value UpdateNativeBrowserShellOmnibox(napi_env env, napi_callback_info info) {
  size_t argc = 3;
  napi_value args[3];
  napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  if (argc < 3) return BooleanValue(env, false);
  std::string shell_id = StringArgument(env, args[0]);
  std::string prompt_id = StringArgument(env, args[1]);
  std::string payload_json = StringArgument(env, args[2]);
  auto found = Shells().find(shell_id);
  if (found == Shells().end() || !found->second->swift_controller ||
      found->second->omnibox_prompt_id != prompt_id) {
    return BooleanValue(env, false);
  }
  return BooleanValue(env, RadiusNativeTabsUpdateOmnibox(
                             found->second->swift_controller,
                             payload_json.c_str()));
}

napi_value HideNativeBrowserShellOmnibox(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value args[2];
  napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  if (argc < 2) return BooleanValue(env, false);
  std::string shell_id = StringArgument(env, args[0]);
  std::string prompt_id = StringArgument(env, args[1]);
  auto found = Shells().find(shell_id);
  if (found == Shells().end() || !found->second->swift_controller ||
      found->second->omnibox_prompt_id != prompt_id) {
    return BooleanValue(env, false);
  }
  bool hidden = RadiusNativeTabsHideOmnibox(
    found->second->swift_controller, prompt_id.c_str());
  ReleaseOmniboxCallbacks(found->second.get());
  return BooleanValue(env, hidden);
}

napi_value GetNativeBrowserShellPerformanceTraceForTest(
  napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value args[1];
  napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  if (argc < 1) return OwnedStringOrNullValue(env, nullptr);
  auto found = Shells().find(StringArgument(env, args[0]));
  if (found == Shells().end() || !found->second->swift_controller) {
    return OwnedStringOrNullValue(env, nullptr);
  }
  return OwnedStringOrNullValue(
    env, RadiusNativeTabsCopyPerformanceTraceForTest(found->second->swift_controller));
}

napi_value GetNativeBrowserShellPinnedFaviconDiagnosticsForTest(
  napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value args[1];
  napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  if (argc < 1) return OwnedStringOrNullValue(env, nullptr);
  std::string shell_id = StringArgument(env, args[0]);
  auto found = Shells().find(shell_id);
  if (found == Shells().end() || !found->second->swift_controller) {
    return OwnedStringOrNullValue(env, nullptr);
  }
  return OwnedStringOrNullValue(
    env,
    RadiusNativeTabsCopyPinnedFaviconDiagnosticsForTest(
      found->second->swift_controller));
}

napi_value GetNativeBrowserShellOmniboxDiagnosticsForTest(
  napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value args[1];
  napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  if (argc < 1) return OwnedStringOrNullValue(env, nullptr);
  std::string shell_id = StringArgument(env, args[0]);
  auto found = Shells().find(shell_id);
  if (found == Shells().end() || !found->second->swift_controller) {
    return OwnedStringOrNullValue(env, nullptr);
  }
  return OwnedStringOrNullValue(
    env,
    RadiusNativeTabsCopyOmniboxDiagnosticsForTest(
      found->second->swift_controller));
}

napi_value ReplaceNativeBrowserShellOmniboxTextForTest(
  napi_env env, napi_callback_info info) {
  size_t argc = 3;
  napi_value args[3];
  napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  if (argc < 3) return BooleanValue(env, false);
  std::string shell_id = StringArgument(env, args[0]);
  std::string prompt_id = StringArgument(env, args[1]);
  std::string value = StringArgument(env, args[2]);
  auto found = Shells().find(shell_id);
  if (found == Shells().end() || !found->second->swift_controller ||
      prompt_id.empty()) {
    return BooleanValue(env, false);
  }
  return BooleanValue(env, RadiusNativeTabsReplaceOmniboxTextForTest(
    found->second->swift_controller, prompt_id.c_str(), value.c_str()));
}

napi_value ShowNativeBrowserShellBookmarkPopover(
  napi_env env, napi_callback_info info) {
  size_t argc = 4;
  napi_value args[4];
  napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  if (argc < 4) return BooleanValue(env, false);
  std::string shell_id = StringArgument(env, args[0]);
  std::string prompt_id = StringArgument(env, args[1]);
  std::string payload_json = StringArgument(env, args[2]);
  auto found = Shells().find(shell_id);
  if (found == Shells().end() || !found->second->swift_controller ||
      prompt_id.empty() || payload_json.empty()) {
    return BooleanValue(env, false);
  }
  auto* shell = found->second.get();
  if (!shell->bookmark_popover_prompt_id.empty()) {
    RadiusNativeTabsHideBookmarkPopover(
      shell->swift_controller, shell->bookmark_popover_prompt_id.c_str());
    ReleaseBookmarkPopoverCallbacks(shell);
  }

  napi_value resource_name;
  napi_create_string_utf8(env, "RadiusNativeShellBookmarkPopoverResolve",
    NAPI_AUTO_LENGTH, &resource_name);
  if (napi_create_threadsafe_function(
        env, args[3], nullptr, resource_name, 0, 1, nullptr, nullptr, nullptr,
        &InvokeJSONCallback,
        &shell->bookmark_popover_resolve_tsfn) != napi_ok) {
    return BooleanValue(env, false);
  }
  napi_unref_threadsafe_function(env, shell->bookmark_popover_resolve_tsfn);

  shell->bookmark_popover_prompt_id = prompt_id;
  bool shown = RadiusNativeTabsShowBookmarkPopover(
    shell->swift_controller, prompt_id.c_str(), payload_json.c_str(),
    &EmitSwiftBookmarkPopoverResolve, shell);
  if (!shown) {
    ReleaseBookmarkPopoverCallbacks(shell);
    return BooleanValue(env, false);
  }
  return BooleanValue(env, true);
}

napi_value HideNativeBrowserShellBookmarkPopover(
  napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value args[2];
  napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  if (argc < 2) return BooleanValue(env, false);
  std::string shell_id = StringArgument(env, args[0]);
  std::string prompt_id = StringArgument(env, args[1]);
  auto found = Shells().find(shell_id);
  if (found == Shells().end() || !found->second->swift_controller ||
      found->second->bookmark_popover_prompt_id != prompt_id) {
    return BooleanValue(env, false);
  }
  bool hidden = RadiusNativeTabsHideBookmarkPopover(
    found->second->swift_controller, prompt_id.c_str());
  if (!hidden) ReleaseBookmarkPopoverCallbacks(found->second.get());
  return BooleanValue(env, hidden);
}

napi_value ShowNativeBrowserShellSiteMenu(
  napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value args[2];
  napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  if (argc < 2) return OwnedStringOrNullValue(env, nullptr);
  std::string shell_id = StringArgument(env, args[0]);
  std::string payload_json = StringArgument(env, args[1]);
  auto found = Shells().find(shell_id);
  if (found == Shells().end() || !found->second->swift_controller ||
      payload_json.empty()) {
    return OwnedStringOrNullValue(env, nullptr);
  }
  return OwnedStringOrNullValue(env, RadiusNativeTabsShowSiteMenu(
    found->second->swift_controller, payload_json.c_str()));
}

napi_value ShowNativeBrowserShellPermissionPopover(
  napi_env env, napi_callback_info info) {
  size_t argc = 4;
  napi_value args[4];
  napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  if (argc < 4) return BooleanValue(env, false);
  std::string shell_id = StringArgument(env, args[0]);
  std::string prompt_id = StringArgument(env, args[1]);
  std::string payload_json = StringArgument(env, args[2]);
  auto found = Shells().find(shell_id);
  if (found == Shells().end() || !found->second->swift_controller ||
      prompt_id.empty() || payload_json.empty()) {
    return BooleanValue(env, false);
  }
  auto* shell = found->second.get();
  if (!shell->permission_popover_prompt_id.empty()) {
    RadiusNativeTabsHidePermissionPopover(
      shell->swift_controller, shell->permission_popover_prompt_id.c_str());
    ReleasePermissionPopoverCallbacks(shell);
  }

  napi_value resource_name;
  napi_create_string_utf8(env, "RadiusNativeShellPermissionPopoverResolve",
    NAPI_AUTO_LENGTH, &resource_name);
  if (napi_create_threadsafe_function(
        env, args[3], nullptr, resource_name, 0, 1, nullptr, nullptr, nullptr,
        &InvokeJSONCallback,
        &shell->permission_popover_resolve_tsfn) != napi_ok) {
    return BooleanValue(env, false);
  }
  napi_unref_threadsafe_function(env, shell->permission_popover_resolve_tsfn);

  shell->permission_popover_prompt_id = prompt_id;
  bool shown = RadiusNativeTabsShowPermissionPopover(
    shell->swift_controller, prompt_id.c_str(), payload_json.c_str(),
    &EmitSwiftPermissionPopoverResolve, shell);
  if (!shown) {
    ReleasePermissionPopoverCallbacks(shell);
    return BooleanValue(env, false);
  }
  return BooleanValue(env, true);
}

napi_value HideNativeBrowserShellPermissionPopover(
  napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value args[2];
  napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  if (argc < 2) return BooleanValue(env, false);
  std::string shell_id = StringArgument(env, args[0]);
  std::string prompt_id = StringArgument(env, args[1]);
  auto found = Shells().find(shell_id);
  if (found == Shells().end() || !found->second->swift_controller ||
      found->second->permission_popover_prompt_id != prompt_id) {
    return BooleanValue(env, false);
  }
  bool hidden = RadiusNativeTabsHidePermissionPopover(
    found->second->swift_controller, prompt_id.c_str());
  if (!hidden) ReleasePermissionPopoverCallbacks(found->second.get());
  return BooleanValue(env, hidden);
}

napi_value ShowNativeBrowserShellFindInPage(
  napi_env env, napi_callback_info info) {
  size_t argc = 4;
  napi_value args[4];
  napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  if (argc < 4) return BooleanValue(env, false);
  std::string shell_id = StringArgument(env, args[0]);
  std::string session_id = StringArgument(env, args[1]);
  std::string payload_json = StringArgument(env, args[2]);
  auto found = Shells().find(shell_id);
  if (found == Shells().end() || !found->second->swift_controller ||
      session_id.empty() || payload_json.empty()) {
    return BooleanValue(env, false);
  }
  auto* shell = found->second.get();
  if (!shell->find_in_page_session_id.empty()) {
    RadiusNativeTabsHideFindInPage(
      shell->swift_controller, shell->find_in_page_session_id.c_str());
    ReleaseFindInPageCallbacks(shell);
  }

  napi_value resource_name;
  napi_create_string_utf8(env, "RadiusNativeShellFindInPageEvent",
    NAPI_AUTO_LENGTH, &resource_name);
  if (napi_create_threadsafe_function(
        env, args[3], nullptr, resource_name, 0, 1, nullptr, nullptr, nullptr,
        &InvokeJSONCallback, &shell->find_in_page_event_tsfn) != napi_ok) {
    return BooleanValue(env, false);
  }
  napi_unref_threadsafe_function(env, shell->find_in_page_event_tsfn);

  shell->find_in_page_session_id = session_id;
  bool shown = RadiusNativeTabsShowFindInPage(
    shell->swift_controller, session_id.c_str(), payload_json.c_str(),
    &EmitSwiftFindInPageEvent, shell);
  if (!shown) {
    ReleaseFindInPageCallbacks(shell);
    return BooleanValue(env, false);
  }
  return BooleanValue(env, true);
}

napi_value UpdateNativeBrowserShellFindInPage(
  napi_env env, napi_callback_info info) {
  size_t argc = 3;
  napi_value args[3];
  napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  if (argc < 3) return BooleanValue(env, false);
  std::string shell_id = StringArgument(env, args[0]);
  std::string session_id = StringArgument(env, args[1]);
  std::string payload_json = StringArgument(env, args[2]);
  auto found = Shells().find(shell_id);
  if (found == Shells().end() || !found->second->swift_controller ||
      found->second->find_in_page_session_id != session_id ||
      payload_json.empty()) {
    return BooleanValue(env, false);
  }
  return BooleanValue(env, RadiusNativeTabsUpdateFindInPage(
    found->second->swift_controller, session_id.c_str(), payload_json.c_str()));
}

napi_value HideNativeBrowserShellFindInPage(
  napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value args[2];
  napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  if (argc < 2) return BooleanValue(env, false);
  std::string shell_id = StringArgument(env, args[0]);
  std::string session_id = StringArgument(env, args[1]);
  auto found = Shells().find(shell_id);
  if (found == Shells().end() || !found->second->swift_controller ||
      found->second->find_in_page_session_id != session_id) {
    return BooleanValue(env, false);
  }
  bool hidden = RadiusNativeTabsHideFindInPage(
    found->second->swift_controller, session_id.c_str());
  ReleaseFindInPageCallbacks(found->second.get());
  return BooleanValue(env, hidden);
}

napi_value ShowNativeBrowserShellDownloadsPopover(
  napi_env env, napi_callback_info info) {
  size_t argc = 3;
  napi_value args[3];
  napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  if (argc < 3) return BooleanValue(env, false);
  std::string shell_id = StringArgument(env, args[0]);
  std::string payload_json = StringArgument(env, args[1]);
  auto found = Shells().find(shell_id);
  if (found == Shells().end() || !found->second->swift_controller ||
      payload_json.empty()) {
    return BooleanValue(env, false);
  }
  auto* shell = found->second.get();
  if (shell->downloads_action_tsfn) {
    RadiusNativeTabsHideDownloadsPopover(shell->swift_controller);
    ReleaseDownloadsCallbacks(shell);
  }

  napi_value resource_name;
  napi_create_string_utf8(env, "RadiusNativeShellDownloadsAction",
    NAPI_AUTO_LENGTH, &resource_name);
  if (napi_create_threadsafe_function(
        env, args[2], nullptr, resource_name, 0, 1, nullptr, nullptr, nullptr,
        &InvokeJSONCallback, &shell->downloads_action_tsfn) != napi_ok) {
    return BooleanValue(env, false);
  }
  napi_unref_threadsafe_function(env, shell->downloads_action_tsfn);

  bool shown = RadiusNativeTabsShowDownloadsPopover(
    shell->swift_controller, payload_json.c_str(),
    &EmitSwiftDownloadsAction, shell);
  if (!shown) {
    ReleaseDownloadsCallbacks(shell);
    return BooleanValue(env, false);
  }
  return BooleanValue(env, true);
}

napi_value UpdateNativeBrowserShellDownloadsPopover(
  napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value args[2];
  napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  if (argc < 2) return BooleanValue(env, false);
  std::string shell_id = StringArgument(env, args[0]);
  std::string payload_json = StringArgument(env, args[1]);
  auto found = Shells().find(shell_id);
  if (found == Shells().end() || !found->second->swift_controller ||
      !found->second->downloads_action_tsfn || payload_json.empty()) {
    return BooleanValue(env, false);
  }
  return BooleanValue(env, RadiusNativeTabsUpdateDownloadsPopover(
    found->second->swift_controller, payload_json.c_str()));
}

napi_value HideNativeBrowserShellDownloadsPopover(
  napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value args[1];
  napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  if (argc < 1) return BooleanValue(env, false);
  std::string shell_id = StringArgument(env, args[0]);
  auto found = Shells().find(shell_id);
  if (found == Shells().end() || !found->second->swift_controller) {
    return BooleanValue(env, false);
  }
  bool hidden = RadiusNativeTabsHideDownloadsPopover(
    found->second->swift_controller);
  ReleaseDownloadsCallbacks(found->second.get());
  return BooleanValue(env, hidden);
}

napi_value IsNativeBrowserShellDownloadsPopoverVisible(
  napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value args[1];
  napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  if (argc < 1) return BooleanValue(env, false);
  std::string shell_id = StringArgument(env, args[0]);
  auto found = Shells().find(shell_id);
  if (found == Shells().end() || !found->second->swift_controller) {
    return BooleanValue(env, false);
  }
  return BooleanValue(env, RadiusNativeTabsIsDownloadsPopoverVisible(
    found->second->swift_controller));
}

napi_value ShowNativeBrowserShellPasswordSavePrompt(
  napi_env env, napi_callback_info info) {
  size_t argc = 4;
  napi_value args[4];
  napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  if (argc < 4) return BooleanValue(env, false);
  std::string shell_id = StringArgument(env, args[0]);
  std::string prompt_id = StringArgument(env, args[1]);
  std::string payload_json = StringArgument(env, args[2]);
  auto found = Shells().find(shell_id);
  if (found == Shells().end() || !found->second->swift_controller ||
      prompt_id.empty() || payload_json.empty()) {
    return BooleanValue(env, false);
  }
  auto* shell = found->second.get();
  if (!shell->password_save_prompt_id.empty()) {
    RadiusNativeTabsHidePasswordSavePrompt(
      shell->swift_controller, shell->password_save_prompt_id.c_str());
    ReleasePasswordSavePromptCallbacks(shell);
  }

  napi_value resource_name;
  napi_create_string_utf8(env, "RadiusNativeShellPasswordSavePromptResolve",
    NAPI_AUTO_LENGTH, &resource_name);
  if (napi_create_threadsafe_function(
        env, args[3], nullptr, resource_name, 0, 1, nullptr, nullptr, nullptr,
        &InvokeJSONCallback,
        &shell->password_save_prompt_resolve_tsfn) != napi_ok) {
    return BooleanValue(env, false);
  }
  napi_unref_threadsafe_function(env, shell->password_save_prompt_resolve_tsfn);
  shell->password_save_prompt_id = prompt_id;
  bool shown = RadiusNativeTabsShowPasswordSavePrompt(
    shell->swift_controller, prompt_id.c_str(), payload_json.c_str(),
    &EmitSwiftPasswordSavePromptResolve, shell);
  if (!shown) {
    ReleasePasswordSavePromptCallbacks(shell);
    return BooleanValue(env, false);
  }
  return BooleanValue(env, true);
}

napi_value HideNativeBrowserShellPasswordSavePrompt(
  napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value args[2];
  napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  if (argc < 2) return BooleanValue(env, false);
  std::string shell_id = StringArgument(env, args[0]);
  std::string prompt_id = StringArgument(env, args[1]);
  auto found = Shells().find(shell_id);
  if (found == Shells().end() || !found->second->swift_controller ||
      found->second->password_save_prompt_id != prompt_id) {
    return BooleanValue(env, false);
  }
  bool hidden = RadiusNativeTabsHidePasswordSavePrompt(
    found->second->swift_controller, prompt_id.c_str());
  if (found->second->password_save_prompt_resolve_tsfn) {
    ReleasePasswordSavePromptCallbacks(found->second.get());
  }
  return BooleanValue(env, hidden);
}

napi_value ShowNativeBrowserShellChooserDialog(
  napi_env env, napi_callback_info info) {
  size_t argc = 4;
  napi_value args[4];
  napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  if (argc < 4) return BooleanValue(env, false);
  std::string shell_id = StringArgument(env, args[0]);
  std::string prompt_id = StringArgument(env, args[1]);
  std::string payload_json = StringArgument(env, args[2]);
  auto found = Shells().find(shell_id);
  if (found == Shells().end() || !found->second->swift_controller ||
      prompt_id.empty() || payload_json.empty()) {
    return BooleanValue(env, false);
  }
  auto* shell = found->second.get();
  if (!shell->chooser_dialog_prompt_id.empty()) {
    RadiusNativeTabsHideChooserDialog(
      shell->swift_controller, shell->chooser_dialog_prompt_id.c_str());
    ReleaseChooserDialogCallbacks(shell);
  }

  napi_value resource_name;
  napi_create_string_utf8(env, "RadiusNativeShellChooserDialogResolve",
    NAPI_AUTO_LENGTH, &resource_name);
  if (napi_create_threadsafe_function(
        env, args[3], nullptr, resource_name, 0, 1, nullptr, nullptr, nullptr,
        &InvokeJSONCallback,
        &shell->chooser_dialog_resolve_tsfn) != napi_ok) {
    return BooleanValue(env, false);
  }
  napi_unref_threadsafe_function(env, shell->chooser_dialog_resolve_tsfn);
  shell->chooser_dialog_prompt_id = prompt_id;
  bool shown = RadiusNativeTabsShowChooserDialog(
    shell->swift_controller, prompt_id.c_str(), payload_json.c_str(),
    &EmitSwiftChooserDialogResolve, shell);
  if (!shown) {
    ReleaseChooserDialogCallbacks(shell);
    return BooleanValue(env, false);
  }
  return BooleanValue(env, true);
}

napi_value UpdateNativeBrowserShellChooserDialog(
  napi_env env, napi_callback_info info) {
  size_t argc = 3;
  napi_value args[3];
  napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  if (argc < 3) return BooleanValue(env, false);
  std::string shell_id = StringArgument(env, args[0]);
  std::string prompt_id = StringArgument(env, args[1]);
  std::string payload_json = StringArgument(env, args[2]);
  auto found = Shells().find(shell_id);
  if (found == Shells().end() || !found->second->swift_controller ||
      found->second->chooser_dialog_prompt_id != prompt_id ||
      payload_json.empty()) {
    return BooleanValue(env, false);
  }
  return BooleanValue(env, RadiusNativeTabsUpdateChooserDialog(
    found->second->swift_controller, prompt_id.c_str(), payload_json.c_str()));
}

napi_value HideNativeBrowserShellChooserDialog(
  napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value args[2];
  napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  if (argc < 2) return BooleanValue(env, false);
  std::string shell_id = StringArgument(env, args[0]);
  std::string prompt_id = StringArgument(env, args[1]);
  auto found = Shells().find(shell_id);
  if (found == Shells().end() || !found->second->swift_controller ||
      found->second->chooser_dialog_prompt_id != prompt_id) {
    return BooleanValue(env, false);
  }
  bool hidden = RadiusNativeTabsHideChooserDialog(
    found->second->swift_controller, prompt_id.c_str());
  if (found->second->chooser_dialog_resolve_tsfn) {
    ReleaseChooserDialogCallbacks(found->second.get());
  }
  return BooleanValue(env, hidden);
}

napi_value ShowNativeBrowserShellAddProjectDialog(
  napi_env env, napi_callback_info info) {
  size_t argc = 4;
  napi_value args[4];
  napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  if (argc < 4) return BooleanValue(env, false);
  std::string shell_id = StringArgument(env, args[0]);
  std::string prompt_id = StringArgument(env, args[1]);
  std::string payload_json = StringArgument(env, args[2]);
  auto found = Shells().find(shell_id);
  if (found == Shells().end() || !found->second->swift_controller ||
      prompt_id.empty() || payload_json.empty()) {
    return BooleanValue(env, false);
  }
  auto* shell = found->second.get();
  if (!shell->add_project_dialog_prompt_id.empty()) {
    RadiusNativeTabsHideAddProjectDialog(
      shell->swift_controller, shell->add_project_dialog_prompt_id.c_str());
    ReleaseAddProjectDialogCallbacks(shell);
  }

  napi_value resource_name;
  napi_create_string_utf8(env, "RadiusNativeShellAddProjectDialogEvent",
    NAPI_AUTO_LENGTH, &resource_name);
  if (napi_create_threadsafe_function(
        env, args[3], nullptr, resource_name, 0, 1, nullptr, nullptr, nullptr,
        &InvokeJSONCallback,
        &shell->add_project_dialog_event_tsfn) != napi_ok) {
    return BooleanValue(env, false);
  }
  napi_unref_threadsafe_function(env, shell->add_project_dialog_event_tsfn);
  shell->add_project_dialog_prompt_id = prompt_id;
  bool shown = RadiusNativeTabsShowAddProjectDialog(
    shell->swift_controller, prompt_id.c_str(), payload_json.c_str(),
    &EmitSwiftAddProjectDialogEvent, shell);
  if (!shown) {
    ReleaseAddProjectDialogCallbacks(shell);
    return BooleanValue(env, false);
  }
  return BooleanValue(env, true);
}

napi_value UpdateNativeBrowserShellAddProjectDialog(
  napi_env env, napi_callback_info info) {
  size_t argc = 3;
  napi_value args[3];
  napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  if (argc < 3) return BooleanValue(env, false);
  std::string shell_id = StringArgument(env, args[0]);
  std::string prompt_id = StringArgument(env, args[1]);
  std::string payload_json = StringArgument(env, args[2]);
  auto found = Shells().find(shell_id);
  if (found == Shells().end() || !found->second->swift_controller ||
      found->second->add_project_dialog_prompt_id != prompt_id ||
      payload_json.empty()) {
    return BooleanValue(env, false);
  }
  bool updated = RadiusNativeTabsUpdateAddProjectDialog(
    found->second->swift_controller, prompt_id.c_str(), payload_json.c_str());
  return BooleanValue(env, updated);
}

// Also how the callback is let go after the card closed itself: the card may
// already be gone, and the answer then is false.
napi_value HideNativeBrowserShellAddProjectDialog(
  napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value args[2];
  napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  if (argc < 2) return BooleanValue(env, false);
  std::string shell_id = StringArgument(env, args[0]);
  std::string prompt_id = StringArgument(env, args[1]);
  auto found = Shells().find(shell_id);
  if (found == Shells().end() || !found->second->swift_controller ||
      found->second->add_project_dialog_prompt_id != prompt_id) {
    return BooleanValue(env, false);
  }
  bool hidden = RadiusNativeTabsHideAddProjectDialog(
    found->second->swift_controller, prompt_id.c_str());
  ReleaseAddProjectDialogCallbacks(found->second.get());
  return BooleanValue(env, hidden);
}

napi_value ShowNativeBrowserShellTabSearch(
  napi_env env, napi_callback_info info) {
  size_t argc = 5;
  napi_value args[5];
  napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  if (argc < 5) return BooleanValue(env, false);
  std::string shell_id = StringArgument(env, args[0]);
  std::string prompt_id = StringArgument(env, args[1]);
  std::string payload_json = StringArgument(env, args[2]);
  auto found = Shells().find(shell_id);
  if (found == Shells().end() || !found->second->swift_controller ||
      prompt_id.empty() || payload_json.empty()) {
    return BooleanValue(env, false);
  }
  auto* shell = found->second.get();
  if (!shell->tab_search_prompt_id.empty()) {
    RadiusNativeTabsHideTabSearch(
      shell->swift_controller, shell->tab_search_prompt_id.c_str());
    ReleaseTabSearchCallbacks(shell);
  }

  napi_value resolve_resource_name;
  napi_create_string_utf8(env, "RadiusNativeShellTabSearchResolve",
    NAPI_AUTO_LENGTH, &resolve_resource_name);
  if (napi_create_threadsafe_function(
        env, args[3], nullptr, resolve_resource_name, 0, 1, nullptr, nullptr,
        nullptr, &InvokeJSONCallback,
        &shell->tab_search_resolve_tsfn) != napi_ok) {
    return BooleanValue(env, false);
  }
  napi_unref_threadsafe_function(env, shell->tab_search_resolve_tsfn);

  napi_value preview_resource_name;
  napi_create_string_utf8(env, "RadiusNativeShellTabSearchPreview",
    NAPI_AUTO_LENGTH, &preview_resource_name);
  if (napi_create_threadsafe_function(
        env, args[4], nullptr, preview_resource_name, 0, 1, nullptr, nullptr,
        nullptr, &InvokeJSONCallback,
        &shell->tab_search_preview_tsfn) != napi_ok) {
    ReleaseTabSearchCallbacks(shell);
    return BooleanValue(env, false);
  }
  napi_unref_threadsafe_function(env, shell->tab_search_preview_tsfn);

  shell->tab_search_prompt_id = prompt_id;
  bool shown = RadiusNativeTabsShowTabSearch(
    shell->swift_controller, prompt_id.c_str(), payload_json.c_str(),
    &EmitSwiftTabSearchResolve, shell, &EmitSwiftTabSearchPreview, shell);
  if (!shown) {
    ReleaseTabSearchCallbacks(shell);
    return BooleanValue(env, false);
  }
  return BooleanValue(env, true);
}

napi_value HideNativeBrowserShellTabSearch(
  napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value args[2];
  napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  if (argc < 2) return BooleanValue(env, false);
  std::string shell_id = StringArgument(env, args[0]);
  std::string prompt_id = StringArgument(env, args[1]);
  auto found = Shells().find(shell_id);
  if (found == Shells().end() || !found->second->swift_controller ||
      found->second->tab_search_prompt_id != prompt_id) {
    return BooleanValue(env, false);
  }
  bool hidden = RadiusNativeTabsHideTabSearch(
    found->second->swift_controller, prompt_id.c_str());
  if (!hidden) ReleaseTabSearchCallbacks(found->second.get());
  return BooleanValue(env, hidden);
}

napi_value ShowNativeBrowserShellContextMenu(
  napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value args[2];
  napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  if (argc < 2) return OwnedStringOrNullValue(env, nullptr);
  std::string shell_id = StringArgument(env, args[0]);
  std::string payload_json = StringArgument(env, args[1]);
  auto found = Shells().find(shell_id);
  if (found == Shells().end() || !found->second->swift_controller ||
      payload_json.empty()) {
    return OwnedStringOrNullValue(env, nullptr);
  }
  return OwnedStringOrNullValue(env, RadiusNativeTabsShowContextMenu(
    found->second->swift_controller, payload_json.c_str()));
}

napi_value ShowNativeBrowserShellTabHoverCard(
  napi_env env, napi_callback_info info) {
  size_t argc = 4;
  napi_value args[4];
  napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  if (argc < 4) return BooleanValue(env, false);
  std::string shell_id = StringArgument(env, args[0]);
  std::string prompt_id = StringArgument(env, args[1]);
  std::string payload_json = StringArgument(env, args[2]);
  auto found = Shells().find(shell_id);
  if (found == Shells().end() || !found->second->swift_controller ||
      prompt_id.empty() || payload_json.empty()) {
    return BooleanValue(env, false);
  }
  auto* shell = found->second.get();
  if (!shell->hover_card_prompt_id.empty() &&
      shell->hover_card_prompt_id != prompt_id) {
    RadiusNativeTabsHideHoverCard(
      shell->swift_controller, shell->hover_card_prompt_id.c_str());
  }
  ReleaseHoverCardCallbacks(shell);

  napi_value event_resource_name;
  napi_create_string_utf8(env, "RadiusNativeShellTabHoverCardEvent",
    NAPI_AUTO_LENGTH, &event_resource_name);
  if (napi_create_threadsafe_function(
        env, args[3], nullptr, event_resource_name, 0, 1, nullptr, nullptr,
        nullptr, &InvokeJSONCallback,
        &shell->hover_card_event_tsfn) != napi_ok) {
    return BooleanValue(env, false);
  }
  napi_unref_threadsafe_function(env, shell->hover_card_event_tsfn);
  shell->hover_card_prompt_id = prompt_id;
  bool shown = RadiusNativeTabsShowHoverCard(
    shell->swift_controller, prompt_id.c_str(), payload_json.c_str(),
    &EmitSwiftHoverCardEvent, shell);
  if (!shown) {
    ReleaseHoverCardCallbacks(shell);
    return BooleanValue(env, false);
  }
  return BooleanValue(env, true);
}

napi_value ShowNativeBrowserShellProfileMenu(
  napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value args[2];
  napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  if (argc < 2) return OwnedStringOrNullValue(env, nullptr);
  std::string shell_id = StringArgument(env, args[0]);
  std::string payload_json = StringArgument(env, args[1]);
  auto found = Shells().find(shell_id);
  if (found == Shells().end() || !found->second->swift_controller ||
      payload_json.empty()) {
    return OwnedStringOrNullValue(env, nullptr);
  }
  return OwnedStringOrNullValue(
    env,
    RadiusNativeTabsShowProfileMenu(
      found->second->swift_controller, payload_json.c_str()));
}

napi_value UpdateNativeBrowserShellTabHoverCard(
  napi_env env, napi_callback_info info) {
  size_t argc = 3;
  napi_value args[3];
  napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  if (argc < 3) return BooleanValue(env, false);
  std::string shell_id = StringArgument(env, args[0]);
  std::string prompt_id = StringArgument(env, args[1]);
  std::string payload_json = StringArgument(env, args[2]);
  auto found = Shells().find(shell_id);
  if (found == Shells().end() || !found->second->swift_controller ||
      found->second->hover_card_prompt_id != prompt_id ||
      payload_json.empty()) {
    return BooleanValue(env, false);
  }
  return BooleanValue(env, RadiusNativeTabsUpdateHoverCard(
    found->second->swift_controller, prompt_id.c_str(), payload_json.c_str()));
}

napi_value HideNativeBrowserShellTabHoverCard(
  napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value args[2];
  napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  if (argc < 2) return BooleanValue(env, false);
  std::string shell_id = StringArgument(env, args[0]);
  std::string prompt_id = StringArgument(env, args[1]);
  auto found = Shells().find(shell_id);
  if (found == Shells().end() || !found->second->swift_controller ||
      found->second->hover_card_prompt_id != prompt_id) {
    return BooleanValue(env, false);
  }
  bool hidden = RadiusNativeTabsHideHoverCard(
    found->second->swift_controller, prompt_id.c_str());
  ReleaseHoverCardCallbacks(found->second.get());
  return BooleanValue(env, hidden);
}

napi_value IsNativeBrowserShellLowGraphicsMode(napi_env env, napi_callback_info) {
  napi_value result = nullptr;
  napi_get_boolean(env, RadiusNativeTabsIsLowGraphicsMode(), &result);
  return result;
}

napi_value Init(napi_env env, napi_value exports) {
  napi_property_descriptor descriptors[] = {
    {"setNativeBrowserShellPaneColorCaptureAllowed", nullptr, SetNativeBrowserShellPaneColorCaptureAllowed,
      nullptr, nullptr, nullptr, napi_default, nullptr},
    {"updateNativeBrowserShellPanePreview", nullptr, UpdateNativeBrowserShellPanePreview,
      nullptr, nullptr, nullptr, napi_default, nullptr},
    {"showNativeBrowserShell", nullptr, ShowNativeBrowserShell, nullptr,
      nullptr, nullptr, napi_default, nullptr},
    {"showNativeBrowserShellWithModelOwner", nullptr, ShowNativeBrowserShellWithModelOwner,
      nullptr, nullptr, nullptr, napi_default, nullptr},
    {"updateNativeBrowserShell", nullptr, UpdateNativeBrowserShell, nullptr,
      nullptr, nullptr, napi_default, nullptr},
    {"updateNativeBrowserShellStateV2", nullptr, UpdateNativeBrowserShell, nullptr,
      nullptr, nullptr, napi_default, nullptr},
    {"updateNativeBrowserShellAppUpdate", nullptr, UpdateNativeBrowserShellAppUpdate, nullptr,
      nullptr, nullptr, napi_default, nullptr},
    {"copyNativeBrowserShellTearOutSource", nullptr,
      CopyNativeBrowserShellTearOutSource, nullptr, nullptr, nullptr,
      napi_default, nullptr},
    {"updateNativeBrowserShellTearOutTarget", nullptr,
      UpdateNativeBrowserShellTearOutTarget, nullptr, nullptr, nullptr,
      napi_default, nullptr},
    {"openNativeBrowserShellTabSearch", nullptr,
      OpenNativeBrowserShellTabSearch, nullptr, nullptr, nullptr,
      napi_default, nullptr},
    {"requestNativeBrowserShellSidebarToggle", nullptr,
      RequestNativeBrowserShellSidebarToggle, nullptr, nullptr, nullptr,
      napi_default, nullptr},
    {"transitionNativeBrowserShellSpace", nullptr, TransitionNativeBrowserShellSpace,
      nullptr, nullptr, nullptr, napi_default, nullptr},
    {"setNativeBrowserShellSpacePresented", nullptr, SetNativeBrowserShellSpacePresented,
      nullptr, nullptr, nullptr, napi_default, nullptr},
    {"enableNativeBrowserShellViewportPresentation", nullptr, EnableNativeBrowserShellViewportPresentation,
      nullptr, nullptr, nullptr, napi_default, nullptr},
    {"acknowledgeNativeBrowserShellViewportPresentation", nullptr, AcknowledgeNativeBrowserShellViewportPresentation,
      nullptr, nullptr, nullptr, napi_default, nullptr},
    {"presentNativeBrowserShellSpace", nullptr, PresentNativeBrowserShellSpace,
      nullptr, nullptr, nullptr, napi_default, nullptr},
    {"rehostNativeBrowserShell", nullptr, RehostNativeBrowserShell,
      nullptr, nullptr, nullptr, napi_default, nullptr},
    {"focusNativeBrowserShellAgentControls", nullptr,
      FocusNativeBrowserShellAgentControls, nullptr, nullptr, nullptr,
      napi_default, nullptr},
    {"requestNativeBrowserShellSplitMenu", nullptr,
      RequestNativeBrowserShellSplitMenu, nullptr, nullptr, nullptr,
      napi_default, nullptr},
    {"performNativeBrowserShellTabDragForTest", nullptr,
      PerformNativeBrowserShellTabDragForTest, nullptr, nullptr, nullptr,
      napi_default, nullptr},
    {"performNativeBrowserShellTabKeyPressForTest", nullptr,
      PerformNativeBrowserShellTabKeyPressForTest, nullptr, nullptr, nullptr,
      napi_default, nullptr},
    {"performNativeBrowserShellSplitResizeForTest", nullptr,
      PerformNativeBrowserShellSplitResizeForTest, nullptr, nullptr, nullptr,
      napi_default, nullptr},
    {"performNativeBrowserShellSplitPaneNavigationForTest", nullptr,
      PerformNativeBrowserShellSplitPaneNavigationForTest, nullptr, nullptr, nullptr,
      napi_default, nullptr},
    {"performNativeBrowserShellSplitPaneOmniboxActivationForTest", nullptr,
      PerformNativeBrowserShellSplitPaneOmniboxActivationForTest, nullptr, nullptr, nullptr,
      napi_default, nullptr},
    {"isNativeBrowserShellSplitPaneOmniboxActivationVisibleForTest", nullptr,
      IsNativeBrowserShellSplitPaneOmniboxActivationVisibleForTest, nullptr, nullptr, nullptr,
      napi_default, nullptr},
    {"performNativeBrowserShellSplitPaneCloseSplitForTest", nullptr,
      PerformNativeBrowserShellSplitPaneCloseSplitForTest, nullptr, nullptr, nullptr,
      napi_default, nullptr},
    {"acknowledgeNativeBrowserShellCommand", nullptr,
      AcknowledgeNativeBrowserShellCommand, nullptr, nullptr, nullptr,
      napi_default, nullptr},
    {"hideNativeBrowserShell", nullptr, HideNativeBrowserShell, nullptr,
      nullptr, nullptr, napi_default, nullptr},
    {"showNativeBrowserShellOmnibox", nullptr, ShowNativeBrowserShellOmnibox,
      nullptr, nullptr, nullptr, napi_default, nullptr},
    {"updateNativeBrowserShellOmnibox", nullptr,
      UpdateNativeBrowserShellOmnibox, nullptr, nullptr, nullptr,
      napi_default, nullptr},
    {"hideNativeBrowserShellOmnibox", nullptr, HideNativeBrowserShellOmnibox,
      nullptr, nullptr, nullptr, napi_default, nullptr},
    {"getNativeBrowserShellPinnedFaviconDiagnosticsForTest", nullptr,
      GetNativeBrowserShellPinnedFaviconDiagnosticsForTest, nullptr, nullptr, nullptr,
      napi_default, nullptr},
    {"getNativeBrowserShellOmniboxDiagnosticsForTest", nullptr,
      GetNativeBrowserShellOmniboxDiagnosticsForTest, nullptr, nullptr, nullptr,
      napi_default, nullptr},
    {"getNativeBrowserShellPerformanceTraceForTest", nullptr,
      GetNativeBrowserShellPerformanceTraceForTest, nullptr, nullptr, nullptr,
      napi_default, nullptr},
    {"replaceNativeBrowserShellOmniboxTextForTest", nullptr,
      ReplaceNativeBrowserShellOmniboxTextForTest, nullptr, nullptr, nullptr,
      napi_default, nullptr},
    {"showNativeBrowserShellBookmarkPopover", nullptr,
      ShowNativeBrowserShellBookmarkPopover, nullptr, nullptr, nullptr,
      napi_default, nullptr},
    {"hideNativeBrowserShellBookmarkPopover", nullptr,
      HideNativeBrowserShellBookmarkPopover, nullptr, nullptr, nullptr,
      napi_default, nullptr},
    {"showNativeBrowserShellSiteMenu", nullptr,
      ShowNativeBrowserShellSiteMenu, nullptr, nullptr, nullptr,
      napi_default, nullptr},
    {"showNativeBrowserShellPermissionPopover", nullptr,
      ShowNativeBrowserShellPermissionPopover, nullptr, nullptr, nullptr,
      napi_default, nullptr},
    {"hideNativeBrowserShellPermissionPopover", nullptr,
      HideNativeBrowserShellPermissionPopover, nullptr, nullptr, nullptr,
      napi_default, nullptr},
    {"showNativeBrowserShellFindInPage", nullptr,
      ShowNativeBrowserShellFindInPage, nullptr, nullptr, nullptr,
      napi_default, nullptr},
    {"updateNativeBrowserShellFindInPage", nullptr,
      UpdateNativeBrowserShellFindInPage, nullptr, nullptr, nullptr,
      napi_default, nullptr},
    {"hideNativeBrowserShellFindInPage", nullptr,
      HideNativeBrowserShellFindInPage, nullptr, nullptr, nullptr,
      napi_default, nullptr},
    {"showNativeBrowserShellDownloadsPopover", nullptr,
      ShowNativeBrowserShellDownloadsPopover, nullptr, nullptr, nullptr,
      napi_default, nullptr},
    {"updateNativeBrowserShellDownloadsPopover", nullptr,
      UpdateNativeBrowserShellDownloadsPopover, nullptr, nullptr, nullptr,
      napi_default, nullptr},
    {"hideNativeBrowserShellDownloadsPopover", nullptr,
      HideNativeBrowserShellDownloadsPopover, nullptr, nullptr, nullptr,
      napi_default, nullptr},
    {"isNativeBrowserShellDownloadsPopoverVisible", nullptr,
      IsNativeBrowserShellDownloadsPopoverVisible, nullptr, nullptr, nullptr,
      napi_default, nullptr},
    {"showNativeBrowserShellPasswordSavePrompt", nullptr,
      ShowNativeBrowserShellPasswordSavePrompt, nullptr, nullptr, nullptr,
      napi_default, nullptr},
    {"hideNativeBrowserShellPasswordSavePrompt", nullptr,
      HideNativeBrowserShellPasswordSavePrompt, nullptr, nullptr, nullptr,
      napi_default, nullptr},
    {"showNativeBrowserShellChooserDialog", nullptr,
      ShowNativeBrowserShellChooserDialog, nullptr, nullptr, nullptr,
      napi_default, nullptr},
    {"updateNativeBrowserShellChooserDialog", nullptr,
      UpdateNativeBrowserShellChooserDialog, nullptr, nullptr, nullptr,
      napi_default, nullptr},
    {"hideNativeBrowserShellChooserDialog", nullptr,
      HideNativeBrowserShellChooserDialog, nullptr, nullptr, nullptr,
      napi_default, nullptr},
    {"showNativeBrowserShellAddProjectDialog", nullptr,
      ShowNativeBrowserShellAddProjectDialog, nullptr, nullptr, nullptr,
      napi_default, nullptr},
    {"updateNativeBrowserShellAddProjectDialog", nullptr,
      UpdateNativeBrowserShellAddProjectDialog, nullptr, nullptr, nullptr,
      napi_default, nullptr},
    {"hideNativeBrowserShellAddProjectDialog", nullptr,
      HideNativeBrowserShellAddProjectDialog, nullptr, nullptr, nullptr,
      napi_default, nullptr},
    {"showNativeBrowserShellTabSearch", nullptr,
      ShowNativeBrowserShellTabSearch, nullptr, nullptr, nullptr,
      napi_default, nullptr},
    {"hideNativeBrowserShellTabSearch", nullptr,
      HideNativeBrowserShellTabSearch, nullptr, nullptr, nullptr,
      napi_default, nullptr},
    {"showNativeBrowserShellContextMenu", nullptr,
      ShowNativeBrowserShellContextMenu, nullptr, nullptr, nullptr,
      napi_default, nullptr},
    {"showNativeBrowserShellTabHoverCard", nullptr,
      ShowNativeBrowserShellTabHoverCard, nullptr, nullptr, nullptr,
      napi_default, nullptr},
    {"updateNativeBrowserShellTabHoverCard", nullptr,
      UpdateNativeBrowserShellTabHoverCard, nullptr, nullptr, nullptr,
      napi_default, nullptr},
    {"hideNativeBrowserShellTabHoverCard", nullptr,
      HideNativeBrowserShellTabHoverCard, nullptr, nullptr, nullptr,
      napi_default, nullptr},
    {"showNativeBrowserShellProfileMenu", nullptr,
      ShowNativeBrowserShellProfileMenu, nullptr, nullptr, nullptr,
      napi_default, nullptr},
    {"isNativeBrowserShellLowGraphicsMode", nullptr,
      IsNativeBrowserShellLowGraphicsMode, nullptr, nullptr, nullptr,
      napi_default, nullptr},
  };
  napi_define_properties(
    env, exports, sizeof(descriptors) / sizeof(descriptors[0]), descriptors);
  return exports;
}

NAPI_MODULE(NODE_GYP_MODULE_NAME, Init)
