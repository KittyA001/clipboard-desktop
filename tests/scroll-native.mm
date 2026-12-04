#include <node_api.h>
// 仅测试副本增加生成帧入口，正式模块完全不包含注入接口。
#undef NAPI_MODULE
#define NAPI_MODULE(...)
#include "../native/scroll-capture.mm"

static napi_value injectGeneratedFrame(napi_env env, napi_callback_info) {
    @autoreleasepool {
        if (activeStream == nil) activeStream = [ShitieScrollStream new];
        CVPixelBufferRef image = nullptr;
        NSDictionary *attributes = @{(id)kCVPixelBufferIOSurfacePropertiesKey: @{}};
        CVReturn result = CVPixelBufferCreate(kCFAllocatorDefault, 3, 2, kCVPixelFormatType_32BGRA, (__bridge CFDictionaryRef)attributes, &image);
        if (result != kCVReturnSuccess) { napi_throw_error(env, nullptr, "生成帧失败"); return nullptr; }
        CVPixelBufferLockBaseAddress(image, 0);
        unsigned char *bytes = static_cast<unsigned char *>(CVPixelBufferGetBaseAddress(image));
        const size_t stride = CVPixelBufferGetBytesPerRow(image);
        for (size_t row = 0; row < 2; row++) for (size_t x = 0; x < 3; x++) {
            const unsigned char pixel[] = {static_cast<unsigned char>(10 + row), static_cast<unsigned char>(20 + x), 30, 255};
            std::memcpy(bytes + row * stride + x * 4, pixel, 4);
        }
        CVPixelBufferUnlockBaseAddress(image, 0);
        CMVideoFormatDescriptionRef format = nullptr;
        CMVideoFormatDescriptionCreateForImageBuffer(kCFAllocatorDefault, image, &format);
        CMSampleTimingInfo timing = {kCMTimeInvalid, kCMTimeZero, kCMTimeInvalid};
        CMSampleBufferRef sample = nullptr;
        CMSampleBufferCreateReadyWithImageBuffer(kCFAllocatorDefault, image, format, &timing, &sample);
        CFRelease(format);
        CVPixelBufferRelease(image);
        NSMutableArray *attachments = (__bridge NSMutableArray *)CMSampleBufferGetSampleAttachmentsArray(sample, YES);
        attachments.firstObject[SCStreamFrameInfoStatus] = @(SCFrameStatusComplete);
        [activeStream stream:activeStream.stream didOutputSampleBuffer:sample ofType:SCStreamOutputTypeScreen];
        CFRelease(sample);
        napi_value value; napi_get_undefined(env, &value); return value;
    }
}

// 直接调用拦截逻辑，不注册全局监听或投递任何鼠标事件。
static napi_value verifyClickInterception(napi_env env, napi_callback_info) {
    clickBounds = CGRectMake(-400, 20, 100, 100);
    CGEventRef event = CGEventCreate(nullptr);
    if (event == nullptr) { napi_throw_error(env, nullptr, "生成测试事件失败"); return nullptr; }
    CGEventSetLocation(event, CGPointMake(-200, 40));
    const bool outsidePasses = interceptClick(nullptr, kCGEventLeftMouseDown, event, nullptr) == event && clickState == 0;
    CGEventSetLocation(event, CGPointMake(-350, 40));
    const bool insideStops = interceptClick(nullptr, kCGEventLeftMouseDown, event, nullptr) == nullptr && clickState == 1;
    CGEventSetLocation(event, CGPointMake(-200, 40));
    const bool releaseStops = interceptClick(nullptr, kCGEventLeftMouseUp, event, nullptr) == nullptr && clickState == 2;
    CFRelease(event);
    stopInput();
    if (!outsidePasses || !insideStops || !releaseStops) { napi_throw_error(env, nullptr, "选区点击拦截失败"); return nullptr; }
    napi_value value; napi_get_undefined(env, &value); return value;
}

NAPI_MODULE_INIT() {
    initialize(env, exports);
    const napi_property_descriptor generated = {"injectGeneratedFrame", nullptr, injectGeneratedFrame, nullptr, nullptr, nullptr, napi_default, nullptr};
    napi_define_properties(env, exports, 1, &generated);
    const napi_property_descriptor input = {"verifyClickInterception", nullptr, verifyClickInterception, nullptr, nullptr, nullptr, napi_default, nullptr};
    napi_define_properties(env, exports, 1, &input);
    return exports;
}
