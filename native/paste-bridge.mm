#import <AppKit/AppKit.h>
#import <ApplicationServices/ApplicationServices.h>
#include <node_api.h>
#include <unistd.h>
#include <math.h>
#include <string.h>
#include "paste-events.h"

// 原生模块加载在 Electron 主进程内，共用「拾贴」的辅助功能授权。
static napi_value fail(napi_env env, const char *message) {
    napi_throw_error(env, nullptr, message);
    return nullptr;
}

static napi_value booleanValue(napi_env env, bool value) {
    napi_value result;
    napi_get_boolean(env, value, &result);
    return result;
}

static napi_value numberValue(napi_env env, double value) {
    napi_value result;
    napi_create_double(env, value, &result);
    return result;
}

// 权限页前后台切换、关闭鼠标事件直接通知主进程，不等待低频轮询。
@interface SHTPermissionWindowObserver : NSObject {
@public
    napi_env environment;
    napi_ref callback;
    napi_async_context context;
    BOOL notifying;
    BOOL stopped;
}
@property(nonatomic, weak) NSWindow *window;
@property(nonatomic) BOOL originalHidesOnDeactivate;
@property(nonatomic) NSWindowAnimationBehavior originalAnimation;
@property(nonatomic, strong) NSMutableArray *tokens;
@property(nonatomic, strong) id mouseMonitor;
- (void)notify;
- (void)stop;
@end

@implementation SHTPermissionWindowObserver
- (void)releaseCallback {
    if (callback != nullptr) { napi_delete_reference(environment, callback); callback = nullptr; }
    if (context != nullptr) { napi_async_destroy(environment, context); context = nullptr; }
}
- (void)notify {
    if (stopped || notifying) return;
    napi_handle_scope scope;
    if (napi_open_handle_scope(environment, &scope) != napi_ok) return;
    notifying = YES;
    napi_value function, receiver, result;
    if (napi_get_reference_value(environment, callback, &function) == napi_ok &&
        napi_get_global(environment, &receiver) == napi_ok) {
        napi_make_callback(environment, context, receiver, function, 0, nullptr, &result);
    }
    notifying = NO;
    napi_close_handle_scope(environment, scope);
    // 回调可能同步取消观察，等本次回调结束再释放异步上下文。
    if (stopped) [self releaseCallback];
}
- (void)stop {
    if (stopped) return;
    stopped = YES;
    for (id token in self.tokens) [NSWorkspace.sharedWorkspace.notificationCenter removeObserver:token];
    [self.tokens removeAllObjects];
    if (self.mouseMonitor != nil) { [NSEvent removeMonitor:self.mouseMonitor]; self.mouseMonitor = nil; }
    self.window.hidesOnDeactivate = self.originalHidesOnDeactivate;
    self.window.animationBehavior = self.originalAnimation;
    if (!notifying) [self releaseCallback];
}
@end

static SHTPermissionWindowObserver *permissionWindowObserver = nil;

static void stopPermissionWindowObserver(void *) {
    [permissionWindowObserver stop];
    permissionWindowObserver = nil;
}

// 查询与订阅共用同样的窗口校验；不显示窗口、不激活应用或申请权限。
static NSWindow *readManagerWindow(napi_env env, napi_value handle) {
    size_t length = 0;
    void *data = nullptr;
    bool isBuffer = false;
    if (napi_is_buffer(env, handle, &isBuffer) != napi_ok || !isBuffer ||
        napi_get_buffer_info(env, handle, &data, &length) != napi_ok || length != sizeof(void *)) {
        fail(env, "应用窗口句柄无效。"); return nil;
    }
    if (![NSThread isMainThread]) { fail(env, "应用窗口只能在主线程查询。"); return nil; }
    void *pointer = nullptr;
    memcpy(&pointer, data, sizeof(pointer));
    NSWindow *window = pointer == nullptr ? nil : [(__bridge NSView *)pointer window];
    if (window == nil) fail(env, "应用窗口句柄无效。");
    return window;
}

static napi_value observeSystemSettingsWindow(napi_env env, napi_callback_info info) {
    @autoreleasepool {
        size_t count = 2;
        napi_value args[2], resource, name, result;
        napi_valuetype type;
        if (napi_get_cb_info(env, info, &count, args, nullptr, nullptr) != napi_ok || count != 2)
            return fail(env, "应用窗口和事件回调无效。");
        NSWindow *window = readManagerWindow(env, args[0]);
        if (window == nil) return nullptr;
        if (napi_typeof(env, args[1], &type) != napi_ok || type != napi_function)
            return fail(env, "应用窗口事件回调无效。");
        stopPermissionWindowObserver(nullptr);
        SHTPermissionWindowObserver *observer = [SHTPermissionWindowObserver new];
        observer->environment = env;
        napi_create_object(env, &resource);
        napi_create_string_utf8(env, "shitie.permission-window-return", NAPI_AUTO_LENGTH, &name);
        if (napi_create_reference(env, args[1], 1, &observer->callback) != napi_ok ||
            napi_async_init(env, resource, name, &observer->context) != napi_ok) {
            [observer releaseCallback];
            return fail(env, "无法观察系统权限窗口。");
        }
        observer.window = window;
        observer.originalHidesOnDeactivate = window.hidesOnDeactivate;
        observer.originalAnimation = window.animationBehavior;
        window.hidesOnDeactivate = NO;
        window.animationBehavior = NSWindowAnimationBehaviorNone;
        observer.tokens = [NSMutableArray array];
        __weak SHTPermissionWindowObserver *weakObserver = observer;
        for (NSNotificationName event in @[NSWorkspaceDidActivateApplicationNotification,
            NSWorkspaceDidDeactivateApplicationNotification, NSWorkspaceDidHideApplicationNotification,
            NSWorkspaceDidTerminateApplicationNotification]) {
            id token = [NSWorkspace.sharedWorkspace.notificationCenter addObserverForName:event object:nil
                queue:nil usingBlock:^(NSNotification *) {
                    SHTPermissionWindowObserver *current = weakObserver;
                    if (NSThread.isMainThread) [current notify];
                    else dispatch_async(dispatch_get_main_queue(), ^{ [current notify]; });
                }];
            [observer.tokens addObject:token];
        }
        // 全局鼠标事件无需辅助功能权限，覆盖系统设置点关闭但未切换应用的情况。
        observer.mouseMonitor = [NSEvent addGlobalMonitorForEventsMatchingMask:NSEventMaskLeftMouseUp
            handler:^(NSEvent *) { SHTPermissionWindowObserver *current = weakObserver; [current notify]; }];
        permissionWindowObserver = observer;
        napi_get_undefined(env, &result);
        return result;
    }
}

static napi_value stopObservingSystemSettingsWindow(napi_env env, napi_callback_info info) {
    stopPermissionWindowObserver(nullptr);
    napi_value result;
    napi_get_undefined(env, &result);
    return result;
}

// 仅在系统设置处于前台时将原窗口排在它正下方，不激活应用、不改变窗口级别。
static napi_value keepBelowSystemSettings(napi_env env, napi_callback_info info) {
    @autoreleasepool {
        size_t count = 1;
        napi_value handle, result;
        if (napi_get_cb_info(env, info, &count, &handle, nullptr, nullptr) != napi_ok || count != 1)
            return fail(env, "应用窗口句柄无效。");
        NSWindow *manager = readManagerWindow(env, handle);
        if (manager == nil) return nullptr;
        NSRunningApplication *settings = NSWorkspace.sharedWorkspace.frontmostApplication;
        if (permissionWindowObserver.window == manager && manager.isVisible && manager.isOnActiveSpace &&
            [settings.bundleIdentifier isEqualToString:@"com.apple.systempreferences"]) {
            NSArray *windows = CFBridgingRelease(CGWindowListCopyWindowInfo(kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements, kCGNullWindowID));
            NSInteger settingsNumber = 0;
            BOOL adjacent = NO;
            for (NSDictionary *window in windows) {
                if ([window[(id)kCGWindowLayer] intValue] != NSNormalWindowLevel || [window[(id)kCGWindowAlpha] doubleValue] <= 0) continue;
                if (settingsNumber != 0) {
                    adjacent = [window[(id)kCGWindowNumber] integerValue] == manager.windowNumber;
                    break;
                }
                if ([window[(id)kCGWindowOwnerPID] intValue] == settings.processIdentifier)
                    settingsNumber = [window[(id)kCGWindowNumber] integerValue];
            }
            if (settingsNumber != 0 && !adjacent) [manager orderWindow:NSWindowBelow relativeTo:settingsNumber];
        }
        napi_get_undefined(env, &result);
        return result;
    }
}

// 目标进程仅由主进程传入，仍在原生边界校验参数。
static bool readPid(napi_env env, napi_callback_info info, pid_t *pid) {
    size_t count = 1;
    napi_value value;
    double number;
    if (napi_get_cb_info(env, info, &count, &value, nullptr, nullptr) != napi_ok || count != 1 ||
        napi_get_value_double(env, value, &number) != napi_ok || !isfinite(number) || number <= 0 || number > INT32_MAX ||
        number != (int32_t)number) {
        fail(env, "原应用进程编号无效。");
        return false;
    }
    *pid = (pid_t)number;
    return true;
}

static bool targetReady(pid_t pid) {
    const CGEventFlags modifiers = kCGEventFlagMaskCommand | kCGEventFlagMaskControl |
        kCGEventFlagMaskAlternate | kCGEventFlagMaskShift;
    return NSWorkspace.sharedWorkspace.frontmostApplication.processIdentifier == pid &&
        (CGEventSourceFlagsState(kCGEventSourceStateHIDSystemState) & modifiers) == 0;
}

static napi_value isTrusted(napi_env env, napi_callback_info info) {
    return booleanValue(env, AXIsProcessTrusted());
}

// 仅查询系统设置是否仍有可见窗口，不读取窗口标题、画面或其他应用内容。
static napi_value systemSettingsWindowState(napi_env env, napi_callback_info info) {
    @autoreleasepool {
        size_t count = 1;
        napi_value handle;
        if (napi_get_cb_info(env, info, &count, &handle, nullptr, nullptr) != napi_ok || count != 1) return fail(env, "应用窗口句柄无效。");
        NSWindow *manager = readManagerWindow(env, handle);
        if (manager == nil) return nullptr;
        NSRunningApplication *settings = [NSRunningApplication runningApplicationsWithBundleIdentifier:@"com.apple.systempreferences"].firstObject;
        bool visible = false;
        if (settings != nil && !settings.terminated) {
            NSArray *windows = CFBridgingRelease(CGWindowListCopyWindowInfo(kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements, kCGNullWindowID));
            for (NSDictionary *window in windows) {
                if ([window[(id)kCGWindowOwnerPID] intValue] == settings.processIdentifier &&
                    [window[(id)kCGWindowLayer] intValue] == 0 && [window[(id)kCGWindowAlpha] doubleValue] > 0) { visible = true; break; }
            }
        }
        napi_value result;
        napi_create_object(env, &result);
        napi_set_named_property(env, result, "visible", booleanValue(env, visible));
        napi_set_named_property(env, result, "managerOnActiveSpace", booleanValue(env, manager.isOnActiveSpace));
        return result;
    }
}

// 读取前台应用与插入点坐标，不读取输入框内容。
static napi_value getTarget(napi_env env, napi_callback_info info) {
    @autoreleasepool {
        NSRunningApplication *application = NSWorkspace.sharedWorkspace.frontmostApplication;
        if (application == nil) return fail(env, "找不到当前应用。");
        napi_value result;
        napi_create_object(env, &result);
        napi_set_named_property(env, result, "pid", numberValue(env, application.processIdentifier));
        if (!AXIsProcessTrusted()) return result;

        AXUIElementRef app = AXUIElementCreateApplication(application.processIdentifier);
        CFTypeRef focused = nullptr;
        CFTypeRef range = nullptr;
        CFTypeRef bounds = nullptr;
        if (AXUIElementCopyAttributeValue(app, kAXFocusedUIElementAttribute, &focused) == kAXErrorSuccess &&
            focused != nullptr && CFGetTypeID(focused) == AXUIElementGetTypeID() &&
            AXUIElementCopyAttributeValue((AXUIElementRef)focused, kAXSelectedTextRangeAttribute, &range) == kAXErrorSuccess &&
            range != nullptr &&
            AXUIElementCopyParameterizedAttributeValue((AXUIElementRef)focused, kAXBoundsForRangeParameterizedAttribute,
                range, &bounds) == kAXErrorSuccess && bounds != nullptr && CFGetTypeID(bounds) == AXValueGetTypeID()) {
            CGRect rectangle = CGRectZero;
            if (AXValueGetValue((AXValueRef)bounds, kAXValueTypeCGRect, &rectangle) && rectangle.size.height > 0) {
                napi_value anchor;
                napi_create_object(env, &anchor);
                napi_set_named_property(env, anchor, "x", numberValue(env, CGRectGetMinX(rectangle)));
                napi_set_named_property(env, anchor, "y", numberValue(env, CGRectGetMaxY(rectangle)));
                napi_set_named_property(env, result, "anchor", anchor);
            }
        }
        if (bounds != nullptr) CFRelease(bounds);
        if (range != nullptr) CFRelease(range);
        if (focused != nullptr) CFRelease(focused);
        CFRelease(app);
        return result;
    }
}

// 恢复原应用，焦点稳定与修饰键释放由 TypeScript 异步等待。
static napi_value restore(napi_env env, napi_callback_info info) {
    @autoreleasepool {
        pid_t pid;
        if (!readPid(env, info, &pid)) return nullptr;
        NSRunningApplication *application = [NSRunningApplication runningApplicationWithProcessIdentifier:pid];
        if (application == nil || application.terminated) return fail(env, "原应用已退出，请重新选择粘贴位置。");
        [application activateWithOptions:0];
        napi_value result;
        napi_get_undefined(env, &result);
        return result;
    }
}

static napi_value isTargetReady(napi_env env, napi_callback_info info) {
    @autoreleasepool {
        pid_t pid;
        if (!readPid(env, info, &pid)) return nullptr;
        return booleanValue(env, targetReady(pid));
    }
}

// 在已授权的主进程检查目标并发送一次 Command + V。
static napi_value postPaste(napi_env env, napi_callback_info info) {
    @autoreleasepool {
        pid_t pid;
        if (!readPid(env, info, &pid)) return nullptr;
        if (!AXIsProcessTrusted()) return fail(env, "请先在系统设置的辅助功能中允许拾贴。");
        if (!targetReady(pid)) return fail(env, "输入焦点已变化或修饰键未松开，请重新选择粘贴位置。");
        if (!postPasteEvents(pid)) return fail(env, "无法创建粘贴事件。");
        napi_value result;
        napi_get_undefined(env, &result);
        return result;
    }
}

static napi_value initialize(napi_env env, napi_value exports) {
    const napi_property_descriptor properties[] = {
        {"isTrusted", nullptr, isTrusted, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"systemSettingsWindowState", nullptr, systemSettingsWindowState, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"observeSystemSettingsWindow", nullptr, observeSystemSettingsWindow, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"stopObservingSystemSettingsWindow", nullptr, stopObservingSystemSettingsWindow, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"keepBelowSystemSettings", nullptr, keepBelowSystemSettings, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"getTarget", nullptr, getTarget, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"restore", nullptr, restore, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"isTargetReady", nullptr, isTargetReady, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"postPaste", nullptr, postPaste, nullptr, nullptr, nullptr, napi_default, nullptr}
    };
    napi_define_properties(env, exports, sizeof(properties) / sizeof(properties[0]), properties);
    // 桌面回归测试确认原生代码与应用主进程身份一致。
    napi_set_named_property(env, exports, "processId", numberValue(env, getpid()));
    napi_add_env_cleanup_hook(env, stopPermissionWindowObserver, nullptr);
    return exports;
}

NAPI_MODULE(NODE_GYP_MODULE_NAME, initialize)
