#import <Foundation/Foundation.h>
#import <ImageIO/ImageIO.h>
#import <Vision/Vision.h>
#include <node_api.h>
#include <string>
#include <vector>
#include <algorithm>
#include <cmath>

// OCR 只接收主进程裁剪的冻结原图，不读取屏幕、剪贴板或任何文件。
struct OcrWord {
    std::string text, line;
    double confidence;
    CGRect bounds;
};
struct OcrRequest {
    napi_deferred deferred;
    napi_async_work work;
    __strong NSData *image;
    std::vector<OcrWord> words;
    std::string error;
    bool wholeLines = false;
    bool table = false;
    std::vector<double> columns, rows;
    size_t width = 0, height = 0;
};

// 长直线检测在 OCR 工作线程执行，浅灰表格线也参与；文字笔画不会满足连续长度要求。
static void recognizeGrid(CGImageRef image, OcrRequest *job) {
    const size_t width = CGImageGetWidth(image), height = CGImageGetHeight(image);
    job->width = width; job->height = height;
    std::vector<unsigned char> pixels(width * height * 4, 255);
    CGColorSpaceRef colorSpace = CGColorSpaceCreateDeviceRGB();
    CGContextRef context = CGBitmapContextCreate(pixels.data(), width, height, 8, width * 4, colorSpace,
        kCGImageAlphaPremultipliedLast | kCGBitmapByteOrder32Big);
    CGColorSpaceRelease(colorSpace);
    if (context == nullptr) return;
    CGContextSetRGBFillColor(context, 1, 1, 1, 1);
    CGContextFillRect(context, CGRectMake(0, 0, width, height));
    CGContextDrawImage(context, CGRectMake(0, 0, width, height), image);
    CGContextRelease(context);
    auto dark = [&](size_t x, size_t y) {
        const unsigned char *p = &pixels[(y * width + x) * 4];
        return std::max({p[0], p[1], p[2]}) < 236 && std::max({p[0], p[1], p[2]}) - std::min({p[0], p[1], p[2]}) < 32;
    };
    auto lines = [&](bool vertical) {
        const size_t length = vertical ? height : width, count = vertical ? width : height;
        std::vector<double> edges;
        size_t start = count;
        for (size_t outer = 0; outer <= count; outer++) {
            size_t run = 0, longest = 0;
            if (outer < count) for (size_t inner = 0; inner < length; inner++) {
                run = dark(vertical ? outer : inner, vertical ? inner : outer) ? run + 1 : 0;
                longest = std::max(longest, run);
            }
            if (longest >= length * 0.55) { if (start == count) start = outer; }
            else if (start != count) {
                if (outer - start <= std::max(8.0, count * 0.01)) edges.push_back((start + outer - 1) / 2.0 / count);
                start = count;
            }
        }
        return edges;
    };
    job->columns = lines(true); job->rows = lines(false);
    // 缺少任一方向的边界时交给文字对齐推断，不把单条分隔线当作网格。
    if (job->columns.size() < 2 || job->rows.size() < 2) { job->columns.clear(); job->rows.clear(); }
}

static void setText(napi_env env, napi_value object, const char *key, const std::string &text) {
    napi_value value;
    napi_create_string_utf8(env, text.data(), text.size(), &value);
    napi_set_named_property(env, object, key, value);
}

// Vision 在工作线程执行，字符位置转换为左上角归一化坐标，供选区内高亮使用。
static void recognize(napi_env env, void *data) {
    auto *job = static_cast<OcrRequest *>(data);
    @autoreleasepool {
        CGImageSourceRef source = CGImageSourceCreateWithData((__bridge CFDataRef)job->image, nullptr);
        if (source == nullptr) { job->error = "识别图片无效。"; return; }
        NSDictionary *properties = CFBridgingRelease(CGImageSourceCopyPropertiesAtIndex(source, 0, nullptr));
        if (properties == nil) { CFRelease(source); job->error = "识别图片无效。"; return; }
        const double width = [properties[(id)kCGImagePropertyPixelWidth] doubleValue];
        const double height = [properties[(id)kCGImagePropertyPixelHeight] doubleValue];
        if (width <= 0 || height <= 0 || width * height > 40000000) {
            CFRelease(source); job->error = "选区过大或过小，请调整后重试。"; return;
        }
        CGImageRef image = CGImageSourceCreateImageAtIndex(source, 0, nullptr);
        CFRelease(source);
        if (image == nullptr) { job->error = "识别图片无效。"; return; }
        VNRecognizeTextRequest *request = [VNRecognizeTextRequest new];
        request.recognitionLevel = VNRequestTextRecognitionLevelAccurate;
        request.usesLanguageCorrection = NO;
        request.recognitionLanguages = @[@"en-US", @"zh-Hans"];
        // 截图翻译保留整行，由 Vision 自动判断原文语言；合计仍使用原来的数字识别配置。
        if (job->wholeLines || job->table) {
            request.automaticallyDetectsLanguage = YES;
            NSArray<NSString *> *supported = [request supportedRecognitionLanguagesAndReturnError:nil];
            NSMutableArray<NSString *> *languages = [NSMutableArray new];
            for (NSString *language in @[@"en-US", @"zh-Hans", @"zh-Hant", @"ja-JP", @"ko-KR", @"fr-FR", @"de-DE", @"es-ES", @"pt-PT", @"it-IT", @"ru-RU"]) {
                if ([supported containsObject:language]) [languages addObject:language];
            }
            if (languages.count > 0) request.recognitionLanguages = languages;
        }
        request.preferBackgroundProcessing = YES;
        VNImageRequestHandler *handler = [[VNImageRequestHandler alloc] initWithCGImage:image options:@{}];
        NSError *error = nil;
        BOOL success = [handler performRequests:@[request] error:&error];
        if (success && job->table) recognizeGrid(image, job);
        CGImageRelease(image);
        if (!success) { job->error = job->table ? "表格识别失败，请调整选区后重试。" : job->wholeLines ? "文字识别失败，请调整选区后重试。" : "数字识别失败，请调整选区后重试。"; return; }
        NSRegularExpression *tokens = [NSRegularExpression regularExpressionWithPattern:@"\\S+" options:0 error:nil];
        for (VNRecognizedTextObservation *observation in request.results) {
            VNRecognizedText *candidate = [observation topCandidates:1].firstObject;
            if (candidate == nil || candidate.string.length == 0) continue;
            NSString *line = candidate.string;
            if (job->wholeLines) {
                CGRect bounds = CGRectIntersection(observation.boundingBox, CGRectMake(0, 0, 1, 1));
                if (!CGRectIsNull(bounds) && !CGRectIsEmpty(bounds)) {
                    job->words.push_back({ [line UTF8String], [line UTF8String], candidate.confidence,
                        CGRectMake(bounds.origin.x, 1 - CGRectGetMaxY(bounds), bounds.size.width, bounds.size.height) });
                }
                if (job->words.size() > 5000) { job->words.clear(); job->error = "文字过多，请缩小选区后重试。"; return; }
                continue;
            }
            for (NSTextCheckingResult *match in [tokens matchesInString:line options:0 range:NSMakeRange(0, line.length)]) {
                VNRectangleObservation *rectangle = [candidate boundingBoxForRange:match.range error:nil];
                CGRect bounds = rectangle == nil ? observation.boundingBox : rectangle.boundingBox;
                // 单字符的范围接口可能返回零宽框，完整单词则使用系统提供的整行文字框。
                if (CGRectIsEmpty(bounds) || CGRectIsNull(bounds)) bounds = observation.boundingBox;
                // 系统可能给出轻微越界的文字框，裁回当前图像以免覆盖工具栏。
                bounds = CGRectIntersection(bounds, CGRectMake(0, 0, 1, 1));
                if (CGRectIsNull(bounds) || CGRectIsEmpty(bounds)) continue;
                job->words.push_back({ [[line substringWithRange:match.range] UTF8String], [line UTF8String], candidate.confidence,
                    CGRectMake(bounds.origin.x, 1 - CGRectGetMaxY(bounds), bounds.size.width, bounds.size.height) });
                if (job->words.size() > 5000) { job->words.clear(); job->error = job->table ? "表格内容无效或过大，请缩小选区后重试。" : "数字过多，请缩小选区后重试。"; return; }
            }
        }
    }
}

// 只在主线程构造 JS 对象，释放工作队列持有的原图和识别结果。
static void finish(napi_env env, napi_status status, void *data) {
    auto *job = static_cast<OcrRequest *>(data);
    if (status != napi_ok || !job->error.empty()) {
        napi_value message, error;
        const std::string text = job->error.empty() ? "数字识别已取消。" : job->error;
        napi_create_string_utf8(env, text.data(), text.size(), &message);
        napi_create_error(env, nullptr, message, &error);
        napi_reject_deferred(env, job->deferred, error);
    } else {
        napi_value result, readings;
        napi_create_array_with_length(env, job->words.size(), &readings);
        for (size_t index = 0; index < job->words.size(); index++) {
            const OcrWord &word = job->words[index];
            napi_value object, value, bounds;
            napi_create_object(env, &object);
            setText(env, object, "text", word.text);
            setText(env, object, "line", word.line);
            napi_create_double(env, word.confidence, &value);
            napi_set_named_property(env, object, "confidence", value);
            napi_create_object(env, &bounds);
            const char *keys[] = {"x", "y", "width", "height"};
            const double coordinates[] = {word.bounds.origin.x, word.bounds.origin.y, word.bounds.size.width, word.bounds.size.height};
            for (int field = 0; field < 4; field++) {
                napi_create_double(env, coordinates[field], &value);
                napi_set_named_property(env, bounds, keys[field], value);
            }
            napi_set_named_property(env, object, "bounds", bounds);
            napi_set_element(env, readings, index, object);
        }
        result = readings;
        if (job->table) {
            napi_create_object(env, &result);
            napi_set_named_property(env, result, "readings", readings);
            auto setLines = [&](const char *name, const std::vector<double> &lines) {
                napi_value array;
                napi_create_array_with_length(env, lines.size(), &array);
                for (size_t index = 0; index < lines.size(); index++) {
                    napi_value value; napi_create_double(env, lines[index], &value); napi_set_element(env, array, index, value);
                }
                napi_set_named_property(env, result, name, array);
            };
            setLines("columns", job->columns); setLines("rows", job->rows);
            napi_value dimension;
            napi_create_double(env, job->width, &dimension); napi_set_named_property(env, result, "width", dimension);
            napi_create_double(env, job->height, &dimension); napi_set_named_property(env, result, "height", dimension);
        }
        napi_resolve_deferred(env, job->deferred, result);
    }
    napi_delete_async_work(env, job->work);
    delete job;
}

static napi_value recognizeImage(napi_env env, napi_callback_info info, bool wholeLines, bool table = false) {
    size_t count = 1, length = 0;
    napi_value argument, promise, name;
    void *bytes = nullptr;
    bool isBuffer = false;
    if (napi_get_cb_info(env, info, &count, &argument, nullptr, nullptr) != napi_ok || count != 1 ||
        napi_is_buffer(env, argument, &isBuffer) != napi_ok || !isBuffer ||
        napi_get_buffer_info(env, argument, &bytes, &length) != napi_ok || length == 0 || length > 64000000) {
        napi_throw_type_error(env, nullptr, "识别图片无效。"); return nullptr;
    }
    auto *job = new OcrRequest();
    job->wholeLines = wholeLines;
    job->table = table;
    job->image = [NSData dataWithBytes:bytes length:length];
    napi_create_promise(env, &job->deferred, &promise);
    napi_create_string_utf8(env, "recognizeCaptureNumbers", NAPI_AUTO_LENGTH, &name);
    if (napi_create_async_work(env, nullptr, name, recognize, finish, job, &job->work) != napi_ok) {
        delete job; napi_throw_error(env, nullptr, "无法开始数字识别。"); return nullptr;
    }
    if (napi_queue_async_work(env, job->work) != napi_ok) {
        napi_delete_async_work(env, job->work); delete job;
        napi_throw_error(env, nullptr, "无法开始数字识别。"); return nullptr;
    }
    return promise;
}

static napi_value recognizeNumbers(napi_env env, napi_callback_info info) { return recognizeImage(env, info, false); }
static napi_value recognizeText(napi_env env, napi_callback_info info) { return recognizeImage(env, info, true); }
static napi_value recognizeTable(napi_env env, napi_callback_info info) { return recognizeImage(env, info, false, true); }

static napi_value initialize(napi_env env, napi_value exports) {
    const napi_property_descriptor properties[] = {
        {"recognizeNumbers", nullptr, recognizeNumbers, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"recognizeText", nullptr, recognizeText, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"recognizeTable", nullptr, recognizeTable, nullptr, nullptr, nullptr, napi_default, nullptr}
    };
    napi_define_properties(env, exports, 3, properties);
    return exports;
}
NAPI_MODULE(NODE_GYP_MODULE_NAME, initialize)
