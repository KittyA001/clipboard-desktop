#import <AppKit/AppKit.h>
#import <CoreGraphics/CoreGraphics.h>
#include <node_api.h>
#include <string.h>

// 仅接收主进程持有的 Electron NSView 句柄，不向渲染进程开放原生窗口访问。
static NSWindow *captureWindow(napi_env env, napi_callback_info info) {
    size_t count = 1, length = 0;
    napi_value value;
    void *data = nullptr;
    bool isBuffer = false;
    if (napi_get_cb_info(env, info, &count, &value, nullptr, nullptr) != napi_ok || count != 1 ||
        napi_is_buffer(env, value, &isBuffer) != napi_ok || !isBuffer ||
        napi_get_buffer_info(env, value, &data, &length) != napi_ok || length != sizeof(void *)) {
        napi_throw_type_error(env, nullptr, "截图窗口句柄无效。");
        return nil;
    }
    void *pointer = nullptr;
    memcpy(&pointer, data, sizeof(pointer));
    if (![NSThread isMainThread]) {
        napi_throw_error(env, nullptr, "截图窗口只能在应用主线程操作。");
        return nil;
    }
    NSWindow *window = pointer == nullptr ? nil : [(__bridge NSView *)pointer window];
    // ElectronNSPanel 继承 ElectronNSWindow，并隐藏 styleMask 中的非激活位，不能按系统 NSPanel 判断。
    Class electronPanelClass = NSClassFromString(@"ElectronNSPanel");
    const bool isElectronPanel = electronPanelClass != Nil && [window isKindOfClass:electronPanelClass];
    const bool isSystemPanel = [window isKindOfClass:[NSPanel class]] &&
        (window.styleMask & NSWindowStyleMaskNonactivatingPanel);
    if (!isElectronPanel && !isSystemPanel) {
        napi_throw_error(env, nullptr, "截图窗口需要使用非激活面板。");
        return nil;
    }
    return window;
}

// 在第一次显示前关闭系统进出场动画，避免冻结图像缩放或淡入造成闪跳。
static napi_value prepareCaptureWindow(napi_env env, napi_callback_info info) {
    @autoreleasepool {
        NSWindow *window = captureWindow(env, info);
        if (window == nil) return nullptr;
        window.animationBehavior = NSWindowAnimationBehaviorNone;
        window.hidesOnDeactivate = NO;
        // 此属性仅属于系统 NSPanel，Electron 面板没有对应的 setter。
        if ([window isKindOfClass:[NSPanel class]]) ((NSPanel *)window).becomesKeyOnlyIfNeeded = NO;
        napi_value result;
        napi_get_undefined(env, &result);
        return result;
    }
}

// 只让非激活面板接收键盘，不激活拾贴或切换原应用、菜单栏及全屏空间。
static napi_value focusCaptureWindow(napi_env env, napi_callback_info info) {
    @autoreleasepool {
        NSWindow *window = captureWindow(env, info);
        if (window == nil) return nullptr;
        [window makeKeyWindow];
        napi_value result;
        napi_get_undefined(env, &result);
        return result;
    }
}

// 只在用户点击授权入口时申请，后台等待系统确认，避免阻塞应用主线程。
struct ScreenCaptureRequest {
    napi_deferred deferred;
    napi_async_work work;
    bool granted = false;
};

static napi_value requestScreenCaptureAccess(napi_env env, napi_callback_info info) {
    auto *request = new ScreenCaptureRequest();
    napi_value promise, name;
    napi_create_promise(env, &request->deferred, &promise);
    napi_create_string_utf8(env, "requestScreenCaptureAccess", NAPI_AUTO_LENGTH, &name);
    napi_create_async_work(env, nullptr, name, [](napi_env, void *data) {
        @autoreleasepool {
            static_cast<ScreenCaptureRequest *>(data)->granted = CGRequestScreenCaptureAccess();
        }
    }, [](napi_env env, napi_status status, void *data) {
        auto *request = static_cast<ScreenCaptureRequest *>(data);
        napi_value result;
        napi_get_boolean(env, status == napi_ok && request->granted, &result);
        napi_resolve_deferred(env, request->deferred, result);
        napi_delete_async_work(env, request->work);
        delete request;
    }, request, &request->work);
    napi_queue_async_work(env, request->work);
    return promise;
}

// 可见普通窗口包含拾贴主界面；截图层尚未显示，不会进入预选列表。
// 只返回边界，截图识别不依赖辅助功能，也不读取窗口内容或标题。
static napi_value getWindows(napi_env env, napi_callback_info info) {
    @autoreleasepool {
        napi_value result;
        napi_create_array(env, &result);
        NSArray *windows = CFBridgingRelease(CGWindowListCopyWindowInfo(
            kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements, kCGNullWindowID));
        uint32_t index = 0;
        for (NSDictionary *window in windows) {
            if ([window[(id)kCGWindowLayer] intValue] != 0 ||
                [window[(id)kCGWindowAlpha] doubleValue] <= 0) continue;
            CGRect bounds;
            if (!CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)window[(id)kCGWindowBounds], &bounds) ||
                bounds.size.width < 40 || bounds.size.height < 40) continue;
            napi_value item;
            napi_create_object(env, &item);
            const char *keys[] = {"id", "x", "y", "width", "height"};
            double values[] = {[window[(id)kCGWindowNumber] doubleValue], bounds.origin.x, bounds.origin.y, bounds.size.width, bounds.size.height};
            for (int field = 0; field < 5; field++) {
                napi_value value;
                napi_create_double(env, values[field], &value);
                napi_set_named_property(env, item, keys[field], value);
            }
            napi_set_element(env, result, index++, item);
        }
        return result;
    }
}

static napi_value initialize(napi_env env, napi_value exports) {
    const napi_property_descriptor properties[] = {
        {"getWindows", nullptr, getWindows, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"requestScreenCaptureAccess", nullptr, requestScreenCaptureAccess, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"prepareCaptureWindow", nullptr, prepareCaptureWindow, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"focusCaptureWindow", nullptr, focusCaptureWindow, nullptr, nullptr, nullptr, napi_default, nullptr}
    };
    napi_define_properties(env, exports, sizeof(properties) / sizeof(properties[0]), properties);
    return exports;
}

NAPI_MODULE(NODE_GYP_MODULE_NAME, initialize)
