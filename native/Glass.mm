#import <AppKit/AppKit.h>
#import <node_api.h>
#import <objc/runtime.h>

static char key;

static bool show(NSView *root, bool on) {
  NSWindow *window = root.window;
  NSView *glass = objc_getAssociatedObject(window, &key);
  if (!on) {
    [glass removeFromSuperview];
    objc_setAssociatedObject(window, &key, nil, OBJC_ASSOCIATION_RETAIN);
    return false;
  }
  if (glass && glass.superview == window.contentView) return true;
  [glass removeFromSuperview];
  if (@available(macOS 26.0, *)) {
    NSView *host = window.contentView;
    if (!host) return false;
    NSGlassEffectView *view = [[NSGlassEffectView alloc] initWithFrame:host.bounds];
    view.translatesAutoresizingMaskIntoConstraints = NO;
    view.style = NSGlassEffectViewStyleRegular;
    view.cornerRadius = 0;
    window.opaque = NO;
    window.backgroundColor = NSColor.clearColor;
    [host addSubview:view positioned:NSWindowBelow relativeTo:nil];
    [NSLayoutConstraint activateConstraints:@[
      [view.leadingAnchor constraintEqualToAnchor:host.leadingAnchor],
      [view.trailingAnchor constraintEqualToAnchor:host.trailingAnchor],
      [view.topAnchor constraintEqualToAnchor:host.topAnchor],
      [view.bottomAnchor constraintEqualToAnchor:host.bottomAnchor],
    ]];
    objc_setAssociatedObject(window, &key, view, OBJC_ASSOCIATION_RETAIN);
    return true;
  }
  return false;
}

static napi_value set(napi_env env, napi_callback_info info) {
  size_t count = 2, length = 0;
  napi_value args[2], result;
  void *bytes = nullptr;
  bool on = false, shown = false;
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  if (count == 2 && napi_get_buffer_info(env, args[0], &bytes, &length) == napi_ok && length == sizeof(void *) &&
      napi_get_value_bool(env, args[1], &on) == napi_ok) {
    NSView *root = (__bridge NSView *)*reinterpret_cast<void **>(bytes);
    @autoreleasepool { shown = show(root, on); }
  }
  napi_get_boolean(env, shown, &result);
  return result;
}

NAPI_MODULE_INIT() {
  napi_value function;
  napi_create_function(env, "set", NAPI_AUTO_LENGTH, set, nullptr, &function);
  napi_set_named_property(env, exports, "set", function);
  return exports;
}
