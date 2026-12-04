#import <AppKit/AppKit.h>
#import <ScreenCaptureKit/ScreenCaptureKit.h>
#import <CoreMedia/CoreMedia.h>
#import <CoreGraphics/CoreGraphics.h>
#import <CoreVideo/CoreVideo.h>
#include <node_api.h>
#include <atomic>
#include <cmath>
#include <cstring>
#include <vector>
#include <string>

// 只保存最新一帧，音频和鼠标光标均不采集；停止后立即释放像素缓冲区。
@interface ShitieScrollStream : NSObject <SCStreamOutput, SCStreamDelegate> {
@public
    CVPixelBufferRef latest;
    uint64_t sequence;
}
@property(nonatomic, strong) SCStream *stream;
@property(nonatomic, strong) dispatch_queue_t queue;
@property(atomic) BOOL cancelled;
@property(atomic, copy) NSString *failure;
@end

@implementation ShitieScrollStream
- (instancetype)init { if ((self = [super init])) { latest = nullptr; sequence = 0; self.queue = dispatch_queue_create("local.shitie.scroll.frames", DISPATCH_QUEUE_SERIAL); } return self; }
- (void)dealloc { if (latest != nullptr) CVPixelBufferRelease(latest); }
- (void)stream:(SCStream *)stream didStopWithError:(NSError *)error { if (!self.cancelled) self.failure = @"长截图采集已中断，请完成或重新截图。"; }
- (void)stream:(SCStream *)stream didOutputSampleBuffer:(CMSampleBufferRef)buffer ofType:(SCStreamOutputType)type {
    if (self.cancelled || type != SCStreamOutputTypeScreen || !CMSampleBufferIsValid(buffer)) return;
    NSArray *attachments = (__bridge NSArray *)CMSampleBufferGetSampleAttachmentsArray(buffer, NO);
    NSDictionary *info = attachments.firstObject;
    if (info == nil || [info[SCStreamFrameInfoStatus] integerValue] != SCFrameStatusComplete) return;
    CVPixelBufferRef image = CMSampleBufferGetImageBuffer(buffer);
    if (image == nullptr || CVPixelBufferGetPixelFormatType(image) != kCVPixelFormatType_32BGRA) return;
    @synchronized(self) {
        if (self.cancelled) return;
        CVPixelBufferRetain(image);
        if (latest != nullptr) CVPixelBufferRelease(latest);
        latest = image;
        sequence++;
    }
}
- (void)stop {
    self.cancelled = YES;
    SCStream *stream = self.stream;
    self.stream = nil;
    [stream stopCaptureWithCompletionHandler:^(NSError *) { [stream removeStreamOutput:self type:SCStreamOutputTypeScreen error:nil]; }];
    @synchronized(self) { if (latest != nullptr) { CVPixelBufferRelease(latest); latest = nullptr; } }
}
@end

static ShitieScrollStream *activeStream;
struct StartScrollJob {
    napi_deferred deferred;
    napi_async_work work;
    __strong ShitieScrollStream *receiver;
    uint32_t display;
    CGRect selection;
    size_t width, height;
    std::vector<uint32_t> excluded;
    std::string error;
};

static bool number(napi_env env, napi_value object, const char *key, double &value) {
    napi_value field;
    return napi_get_named_property(env, object, key, &field) == napi_ok && napi_get_value_double(env, field, &value) == napi_ok && std::isfinite(value);
}

// ScreenCaptureKit 的授权沿用屏幕录制权限，不发起麦克风或辅助功能请求。
static void startCapture(napi_env, void *pointer) {
    auto *job = static_cast<StartScrollJob *>(pointer);
    @autoreleasepool {
        if (!CGPreflightScreenCaptureAccess()) { job->error = "无法读取屏幕画面，请检查屏幕录制权限后重试。"; return; }
        dispatch_semaphore_t contentReady = dispatch_semaphore_create(0);
        __block SCShareableContent *content;
        [SCShareableContent getShareableContentExcludingDesktopWindows:YES onScreenWindowsOnly:NO completionHandler:^(SCShareableContent *result, NSError *) {
            content = result; dispatch_semaphore_signal(contentReady);
        }];
        if (dispatch_semaphore_wait(contentReady, dispatch_time(DISPATCH_TIME_NOW, 12 * NSEC_PER_SEC)) != 0 || content == nil || job->receiver.cancelled) {
            job->error = "无法开始长截图，请重新尝试。"; return;
        }
        SCDisplay *display;
        for (SCDisplay *candidate in content.displays) if (candidate.displayID == job->display) { display = candidate; break; }
        if (display == nil) { job->error = "长截图所在屏幕已断开，请重新截图。"; return; }
        NSMutableArray<SCRunningApplication *> *applications = [NSMutableArray new];
        NSMutableArray<SCWindow *> *exceptions = [NSMutableArray new];
        const pid_t ownPID = getpid();
        for (SCRunningApplication *application in content.applications) if (application.processID == ownPID) [applications addObject:application];
        // 排除本应用的新旧截图层与控制条，但保留原本可见的历史管理窗口和贴图。
        for (SCWindow *window in content.windows) if (window.owningApplication.processID == ownPID) {
            bool excluded = false;
            for (uint32_t identifier : job->excluded) if (identifier == window.windowID) { excluded = true; break; }
            if (!excluded) [exceptions addObject:window];
        }
        SCContentFilter *filter = [[SCContentFilter alloc] initWithDisplay:display excludingApplications:applications exceptingWindows:exceptions];
        SCStreamConfiguration *configuration = [SCStreamConfiguration new];
        configuration.sourceRect = job->selection;
        configuration.width = job->width; configuration.height = job->height;
        configuration.pixelFormat = kCVPixelFormatType_32BGRA;
        configuration.minimumFrameInterval = CMTimeMake(1, 12);
        configuration.queueDepth = 3;
        configuration.showsCursor = NO;
        configuration.capturesAudio = NO;
        configuration.colorSpaceName = kCGColorSpaceSRGB;
        ShitieScrollStream *receiver = job->receiver;
        receiver.stream = [[SCStream alloc] initWithFilter:filter configuration:configuration delegate:receiver];
        NSError *outputError;
        if (![receiver.stream addStreamOutput:receiver type:SCStreamOutputTypeScreen sampleHandlerQueue:receiver.queue error:&outputError]) {
            job->error = "无法开始长截图，请重新尝试。"; return;
        }
        dispatch_semaphore_t started = dispatch_semaphore_create(0);
        __block BOOL success = NO;
        [receiver.stream startCaptureWithCompletionHandler:^(NSError *error) { success = error == nil; dispatch_semaphore_signal(started); }];
        if (dispatch_semaphore_wait(started, dispatch_time(DISPATCH_TIME_NOW, 12 * NSEC_PER_SEC)) != 0 || !success || receiver.cancelled) {
            [receiver stop]; job->error = "无法开始长截图，请重新尝试。";
        }
    }
}

static napi_value start(napi_env env, napi_callback_info info) {
    size_t count = 1;
    napi_value value, nullValue;
    napi_valuetype type;
    bool isNull = false;
    napi_get_null(env, &nullValue);
    if (napi_get_cb_info(env, info, &count, &value, nullptr, nullptr) != napi_ok || count != 1 ||
        napi_typeof(env, value, &type) != napi_ok || type != napi_object || napi_strict_equals(env, value, nullValue, &isNull) != napi_ok || isNull) {
        napi_throw_type_error(env, nullptr, "长截图参数无效。"); return nullptr;
    }
    double display, x, y, width, height, pixelWidth, pixelHeight;
    if (!number(env, value, "displayId", display) || !number(env, value, "x", x) || !number(env, value, "y", y) ||
        !number(env, value, "width", width) || !number(env, value, "height", height) || !number(env, value, "pixelWidth", pixelWidth) || !number(env, value, "pixelHeight", pixelHeight) ||
        display < 1 || display > UINT32_MAX || x < 0 || y < 0 || width < 40 || height < 50 || pixelWidth < 80 || pixelHeight < 100 ||
        std::floor(display) != display || std::floor(pixelWidth) != pixelWidth || std::floor(pixelHeight) != pixelHeight || pixelWidth * pixelHeight > 40000000) {
        napi_throw_type_error(env, nullptr, "长截图参数无效。"); return nullptr;
    }
    if (activeStream != nil) { napi_throw_error(env, nullptr, "已有长截图正在进行。"); return nullptr; }
    auto *job = new StartScrollJob();
    job->display = display; job->selection = CGRectMake(x, y, width, height); job->width = pixelWidth; job->height = pixelHeight;
    napi_value excluded;
    bool isArray = false;
    uint32_t length = 0;
    if (napi_get_named_property(env, value, "excludedWindowIds", &excluded) != napi_ok || napi_is_array(env, excluded, &isArray) != napi_ok || !isArray ||
        napi_get_array_length(env, excluded, &length) != napi_ok || length > 100) {
        delete job; napi_throw_type_error(env, nullptr, "长截图参数无效。"); return nullptr;
    }
    for (uint32_t index = 0; index < length; index++) {
        napi_value item; uint32_t identifier;
        if (napi_get_element(env, excluded, index, &item) != napi_ok || napi_get_value_uint32(env, item, &identifier) != napi_ok || identifier == 0) {
            delete job; napi_throw_type_error(env, nullptr, "长截图参数无效。"); return nullptr;
        }
        job->excluded.push_back(identifier);
    }
    job->receiver = [ShitieScrollStream new];
    activeStream = job->receiver;
    napi_value promise, name;
    napi_create_promise(env, &job->deferred, &promise);
    napi_create_string_utf8(env, "startScrollCapture", NAPI_AUTO_LENGTH, &name);
    napi_status created = napi_create_async_work(env, nullptr, name, startCapture, [](napi_env env, napi_status status, void *pointer) {
        auto *job = static_cast<StartScrollJob *>(pointer);
        if (status != napi_ok || !job->error.empty() || job->receiver.cancelled) {
            [job->receiver stop]; if (activeStream == job->receiver) activeStream = nil;
            napi_value message, error;
            const char *text = job->error.empty() ? "长截图已取消。" : job->error.c_str();
            napi_create_string_utf8(env, text, NAPI_AUTO_LENGTH, &message); napi_create_error(env, nullptr, message, &error);
            napi_reject_deferred(env, job->deferred, error);
        } else { napi_value result; napi_get_undefined(env, &result); napi_resolve_deferred(env, job->deferred, result); }
        napi_delete_async_work(env, job->work); delete job;
    }, job, &job->work);
    if (created != napi_ok || napi_queue_async_work(env, job->work) != napi_ok) {
        [job->receiver stop]; activeStream = nil;
        if (created == napi_ok) napi_delete_async_work(env, job->work);
        delete job; napi_throw_error(env, nullptr, "无法开始长截图，请重新尝试。"); return nullptr;
    }
    return promise;
}

// 只返回新到达的帧，逐行移除系统像素缓冲的字节对齐填充。
static napi_value frame(napi_env env, napi_callback_info info) {
    size_t count = 1; napi_value argument, result; double after = 0;
    napi_get_cb_info(env, info, &count, &argument, nullptr, nullptr);
    if (count != 1 || napi_get_value_double(env, argument, &after) != napi_ok || !std::isfinite(after) || after < 0) { napi_throw_type_error(env, nullptr, "长截图参数无效。"); return nullptr; }
    ShitieScrollStream *receiver = activeStream;
    if (receiver.failure != nil) { napi_throw_error(env, nullptr, receiver.failure.UTF8String); return nullptr; }
    @synchronized(receiver) {
        if (receiver == nil || receiver.cancelled || receiver->latest == nullptr || receiver->sequence <= after) { napi_get_null(env, &result); return result; }
        CVPixelBufferRef image = receiver->latest;
        const size_t width = CVPixelBufferGetWidth(image), height = CVPixelBufferGetHeight(image);
        if (width * height > 40000000 || CVPixelBufferLockBaseAddress(image, kCVPixelBufferLock_ReadOnly) != kCVReturnSuccess) { napi_throw_error(env, nullptr, "长截图画面无法读取。"); return nullptr; }
        const void *bytes = CVPixelBufferGetBaseAddress(image);
        const size_t stride = CVPixelBufferGetBytesPerRow(image);
        void *copy = nullptr; napi_value pixels;
        const napi_status allocated = napi_create_buffer(env, width * height * 4, &copy, &pixels);
        if (allocated != napi_ok || bytes == nullptr || stride < width * 4) { CVPixelBufferUnlockBaseAddress(image, kCVPixelBufferLock_ReadOnly); napi_throw_error(env, nullptr, "长截图画面无法读取。"); return nullptr; }
        for (size_t row = 0; row < height; row++) std::memcpy(static_cast<char *>(copy) + row * width * 4, static_cast<const char *>(bytes) + row * stride, width * 4);
        CVPixelBufferUnlockBaseAddress(image, kCVPixelBufferLock_ReadOnly);
        napi_create_object(env, &result); napi_set_named_property(env, result, "pixels", pixels);
        for (const auto &[name, value] : std::vector<std::pair<const char *, double>>{{"width", double(width)}, {"height", double(height)}, {"sequence", double(receiver->sequence)}}) {
            napi_value field; napi_create_double(env, value, &field); napi_set_named_property(env, result, name, field);
        }
        return result;
    }
}

// 仅在自动滚动期间拦截选区中的一次点击，避免把结束操作传给原页面。
static CFMachPortRef clickTap;
static CFRunLoopSourceRef clickSource;
static CGRect clickBounds;
static int clickState;
static CGEventType pendingMouseUp;

static void stopInput() {
    if (clickSource != nullptr) {
        CFRunLoopRemoveSource(CFRunLoopGetMain(), clickSource, kCFRunLoopCommonModes);
        CFRelease(clickSource);
        clickSource = nullptr;
    }
    if (clickTap != nullptr) {
        CFMachPortInvalidate(clickTap);
        CFRelease(clickTap);
        clickTap = nullptr;
    }
    clickState = 0;
}

static CGEventRef interceptClick(CGEventTapProxy, CGEventType type, CGEventRef event, void *) {
    if (type == kCGEventTapDisabledByTimeout || type == kCGEventTapDisabledByUserInput) {
        if (clickState == 1) clickState = 2;
        CGEventTapEnable(clickTap, true);
        return event;
    }
    if (clickState == 1 && type == pendingMouseUp) { clickState = 2; return nullptr; }
    if (!CGRectContainsPoint(clickBounds, CGEventGetLocation(event))) return event;
    if (type == kCGEventLeftMouseDown || type == kCGEventRightMouseDown || type == kCGEventOtherMouseDown) {
        if (clickState != 0) return event;
        pendingMouseUp = type == kCGEventLeftMouseDown ? kCGEventLeftMouseUp :
            type == kCGEventRightMouseDown ? kCGEventRightMouseUp : kCGEventOtherMouseUp;
        clickState = 1;
        return nullptr;
    }
    return event;
}

static napi_value startInput(napi_env env, napi_callback_info info) {
    size_t count = 1;
    napi_value bounds, result;
    double x, y, width, height;
    if (napi_get_cb_info(env, info, &count, &bounds, nullptr, nullptr) != napi_ok || count != 1 ||
        !number(env, bounds, "x", x) || !number(env, bounds, "y", y) ||
        !number(env, bounds, "width", width) || !number(env, bounds, "height", height) || width <= 0 || height <= 0) {
        napi_throw_type_error(env, nullptr, "长截图参数无效。"); return nullptr;
    }
    const char *permissionError = "自动滚动需要辅助功能权限，请在系统设置中允许拾贴后重试。";
    if (!CGPreflightPostEventAccess()) { napi_throw_error(env, nullptr, permissionError); return nullptr; }
    stopInput();
    const CGEventMask mask = CGEventMaskBit(kCGEventLeftMouseDown) | CGEventMaskBit(kCGEventLeftMouseUp) |
        CGEventMaskBit(kCGEventRightMouseDown) | CGEventMaskBit(kCGEventRightMouseUp) |
        CGEventMaskBit(kCGEventOtherMouseDown) | CGEventMaskBit(kCGEventOtherMouseUp);
    clickTap = CGEventTapCreate(kCGSessionEventTap, kCGHeadInsertEventTap, kCGEventTapOptionDefault, mask, interceptClick, nullptr);
    if (clickTap != nullptr) clickSource = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, clickTap, 0);
    if (clickSource == nullptr) { stopInput(); napi_throw_error(env, nullptr, permissionError); return nullptr; }
    clickBounds = CGRectMake(x, y, width, height);
    CFRunLoopAddSource(CFRunLoopGetMain(), clickSource, kCFRunLoopCommonModes);
    CGEventTapEnable(clickTap, true);
    napi_get_undefined(env, &result);
    return result;
}

static napi_value inputState(napi_env env, napi_callback_info) {
    napi_value result;
    napi_create_int32(env, clickState, &result);
    return result;
}

// 滚轮投递到选区内部，保留系统光标位置和原应用焦点。
static napi_value scrollBy(napi_env env, napi_callback_info info) {
    size_t count = 1;
    napi_value argument, result;
    int32_t distance;
    if (napi_get_cb_info(env, info, &count, &argument, nullptr, nullptr) != napi_ok || count != 1 ||
        napi_get_value_int32(env, argument, &distance) != napi_ok || distance < 1 || distance > 200) {
        napi_throw_type_error(env, nullptr, "长截图参数无效。"); return nullptr;
    }
    if (clickTap != nullptr && clickState == 0) {
        CGEventRef event = CGEventCreateScrollWheelEvent(nullptr, kCGScrollEventUnitPixel, 1, -distance);
        if (event == nullptr) { napi_throw_error(env, nullptr, "无法开始长截图，请重新尝试。"); return nullptr; }
        CGEventSetLocation(event, CGPointMake(CGRectGetMidX(clickBounds), CGRectGetMidY(clickBounds)));
        CGEventPost(kCGSessionEventTap, event);
        CFRelease(event);
    }
    napi_get_undefined(env, &result);
    return result;
}

static napi_value stop(napi_env env, napi_callback_info) {
    stopInput();
    [activeStream stop]; activeStream = nil;
    napi_value result; napi_get_undefined(env, &result); return result;
}
static napi_value initialize(napi_env env, napi_value exports) {
    const napi_property_descriptor properties[] = {
        {"start", nullptr, start, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"startInput", nullptr, startInput, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"inputState", nullptr, inputState, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"scrollBy", nullptr, scrollBy, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"frame", nullptr, frame, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"stop", nullptr, stop, nullptr, nullptr, nullptr, napi_default, nullptr}
    };
    napi_define_properties(env, exports, sizeof(properties) / sizeof(properties[0]), properties);
    napi_add_env_cleanup_hook(env, [](void *) { stopInput(); [activeStream stop]; activeStream = nil; }, nullptr);
    return exports;
}
NAPI_MODULE(NODE_GYP_MODULE_NAME, initialize)
