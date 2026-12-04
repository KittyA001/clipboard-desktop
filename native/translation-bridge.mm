#import <AppKit/AppKit.h>
#include <node_api.h>
#include <dlfcn.h>
#include <string.h>
#include <string>
#include <cmath>

// SwiftUI 翻译视图加载在拾贴进程内，复用菜单栏应用身份，仅在截图内处理本地 OCR 结果。
static void *library = nullptr;
static void (*startTranslation)(const char *) = nullptr;
static void (*hideTranslation)() = nullptr;
static void (*setTranslationLanguage)(const char *) = nullptr;
static void (*stopTranslation)() = nullptr;
static bool (*translationAvailable)() = nullptr;
static double (*embedTranslationText)(void *, const char *, double, double, double, double) = nullptr;
static double (*layoutTranslation)(void *, double, double, double, double) = nullptr;

static napi_value fail(napi_env env, const char *message) { napi_throw_error(env, nullptr, message); return nullptr; }
static napi_value nothing(napi_env env) { napi_value value; napi_get_undefined(env, &value); return value; }

static bool readLanguage(napi_env env, napi_callback_info info, char *language) {
    size_t count = 1, length = 0;
    napi_value value;
    if (napi_get_cb_info(env, info, &count, &value, nullptr, nullptr) != napi_ok || count != 1 ||
        napi_get_value_string_utf8(env, value, language, 16, &length) != napi_ok ||
        strlen(language) != length || (strcmp(language, "zh-CN") != 0 && strcmp(language, "en") != 0)) {
        fail(env, "翻译界面语言无效。"); return false;
    }
    return true;
}

static bool loadService(napi_env env) {
    if (library != nullptr) return true;
    Dl_info location;
    if (dladdr((const void *)&loadService, &location) == 0) { fail(env, "无法定位系统翻译模块。"); return false; }
    NSString *path = [@(location.dli_fname).stringByDeletingLastPathComponent stringByAppendingPathComponent:@"translation-service.dylib"];
    library = dlopen(path.fileSystemRepresentation, RTLD_NOW | RTLD_LOCAL);
    if (library == nullptr) { fail(env, "无法加载系统翻译模块，请重新安装拾贴。"); return false; }
    startTranslation = (void (*)(const char *))dlsym(library, "shitie_translation_start");
    hideTranslation = (void (*)())dlsym(library, "shitie_translation_hide");
    setTranslationLanguage = (void (*)(const char *))dlsym(library, "shitie_translation_language");
    stopTranslation = (void (*)())dlsym(library, "shitie_translation_stop");
    translationAvailable = (bool (*)())dlsym(library, "shitie_translation_available");
    embedTranslationText = (double (*)(void *, const char *, double, double, double, double))dlsym(library, "shitie_translation_embed_text");
    layoutTranslation = (double (*)(void *, double, double, double, double))dlsym(library, "shitie_translation_layout");
    if (startTranslation == nullptr || hideTranslation == nullptr || setTranslationLanguage == nullptr || stopTranslation == nullptr || translationAvailable == nullptr || embedTranslationText == nullptr || layoutTranslation == nullptr) {
        dlclose(library); library = nullptr; fail(env, "系统翻译模块不完整，请重新安装拾贴。"); return false;
    }
    return true;
}

static napi_value start(napi_env env, napi_callback_info info) {
    char language[16];
    if (!readLanguage(env, info, language)) return nullptr;
    if (!NSThread.isMainThread) return fail(env, "翻译功能只能在应用主线程启动。");
    bool supported = NSProcessInfo.processInfo.operatingSystemVersion.majorVersion >= 15;
    if (supported) { if (!loadService(env)) return nullptr; startTranslation(language); }
    napi_value value; napi_get_boolean(env, supported, &value); return value;
}

static napi_value hide(napi_env env, napi_callback_info info) { if (library != nullptr) hideTranslation(); return nothing(env); }
static napi_value language(napi_env env, napi_callback_info info) { char value[16]; if (!readLanguage(env, info, value)) return nullptr; if (library != nullptr) setTranslationLanguage(value); return nothing(env); }

// 截图翻译只接收当前进程校验的 OCR 文本与截图内矩形，不接触剪贴板或重新读取屏幕。
static napi_value available(napi_env env, napi_callback_info info) {
    if (!NSThread.isMainThread) return fail(env, "翻译功能只能在应用主线程启动。");
    napi_value result;
    napi_get_boolean(env, library != nullptr && translationAvailable(), &result);
    return result;
}
// 句柄必须来自主进程持有的 Electron 截图视图，矩形使用窗口内逻辑像素。
static NSView *readView(napi_env env, napi_value value) {
    void *data = nullptr, *pointer = nullptr; size_t length = 0; bool buffer = false;
    if (napi_is_buffer(env, value, &buffer) != napi_ok || !buffer ||
        napi_get_buffer_info(env, value, &data, &length) != napi_ok || length != sizeof(void *)) {
        fail(env, "截图窗口句柄无效。"); return nil;
    }
    memcpy(&pointer, data, sizeof(pointer));
    if (!NSThread.isMainThread) { fail(env, "翻译功能只能在应用主线程启动。"); return nil; }
    NSView *view = (__bridge NSView *)pointer;
    if (view == nil || view.window == nil) { fail(env, "截图窗口句柄无效。"); return nil; }
    return view;
}
static bool readBounds(napi_env env, napi_value object, double *bounds) {
    napi_valuetype type;
    if (napi_typeof(env, object, &type) != napi_ok || type != napi_object) { fail(env, "截图翻译内容无效。"); return false; }
    const char *keys[] = {"x", "y", "width", "height"};
    for (int index = 0; index < 4; index++) {
        napi_value value;
        if (napi_get_named_property(env, object, keys[index], &value) != napi_ok ||
            napi_get_value_double(env, value, &bounds[index]) != napi_ok || !std::isfinite(bounds[index]) || std::abs(bounds[index]) > 1000000) {
            fail(env, "截图翻译内容无效。"); return false;
        }
    }
    if (bounds[0] < 0 || bounds[1] < 0 || bounds[2] <= 0 || bounds[3] <= 0) { fail(env, "截图翻译内容无效。"); return false; }
    return true;
}
static napi_value embedText(napi_env env, napi_callback_info info) {
    size_t count = 3, length = 0; napi_value arguments[3];
    if (napi_get_cb_info(env, info, &count, arguments, nullptr, nullptr) != napi_ok || count != 3 ||
        napi_get_value_string_utf8(env, arguments[1], nullptr, 0, &length) != napi_ok || length == 0 || length > 80000)
        return fail(env, "截图翻译内容无效。");
    std::string text(length + 1, '\0');
    if (napi_get_value_string_utf8(env, arguments[1], text.data(), text.size(), &length) != napi_ok || strlen(text.c_str()) != length)
        return fail(env, "截图翻译内容无效。");
    NSString *content = [NSString stringWithUTF8String:text.c_str()];
    if (content.length > 20000 || [content stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet].length == 0)
        return fail(env, "截图翻译内容无效。");
    double bounds[4];
    if (!readBounds(env, arguments[2], bounds)) return nullptr;
    NSView *view = readView(env, arguments[0]);
    if (view == nil) return nullptr;
    double height = library == nullptr ? 0 : embedTranslationText((__bridge void *)view, text.c_str(), bounds[0], bounds[1], bounds[2], bounds[3]);
    if (height == 0) return fail(env, "请先关闭语言包下载窗口，再重试截图翻译。");
    napi_value result; napi_create_double(env, height, &result); return result;
}
static napi_value layout(napi_env env, napi_callback_info info) {
    size_t count = 2; napi_value arguments[2]; double bounds[4];
    if (napi_get_cb_info(env, info, &count, arguments, nullptr, nullptr) != napi_ok || count != 2)
        return fail(env, "截图翻译内容无效。");
    if (!readBounds(env, arguments[1], bounds)) return nullptr;
    NSView *view = readView(env, arguments[0]);
    if (view == nil) return nullptr;
    double height = library == nullptr ? 0 : layoutTranslation((__bridge void *)view, bounds[0], bounds[1], bounds[2], bounds[3]);
    napi_value result; napi_create_double(env, height, &result); return result;
}
static void cleanup(void *) { if (library != nullptr && stopTranslation != nullptr) stopTranslation(); }
static napi_value stop(napi_env env, napi_callback_info info) { cleanup(nullptr); return nothing(env); }

static napi_value initialize(napi_env env, napi_value exports) {
    napi_property_descriptor properties[] = {
        {"start", nullptr, start, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"hide", nullptr, hide, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"setLanguage", nullptr, language, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"available", nullptr, available, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"embedText", nullptr, embedText, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"layout", nullptr, layout, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"stop", nullptr, stop, nullptr, nullptr, nullptr, napi_default, nullptr}
    };
    napi_define_properties(env, exports, sizeof(properties) / sizeof(properties[0]), properties);
    napi_add_env_cleanup_hook(env, cleanup, nullptr);
    return exports;
}
NAPI_MODULE(NODE_GYP_MODULE_NAME, initialize)
