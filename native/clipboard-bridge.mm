#import <AppKit/AppKit.h>
#include <node_api.h>

// 原生读取所有数据表示，避免浏览器剪贴板 API 丢弃 Office 私有格式。
static napi_value fail(napi_env env, const char *message) {
    napi_throw_error(env, nullptr, message);
    return nullptr;
}

static napi_value numberValue(napi_env env, double value) {
    napi_value result;
    napi_create_double(env, value, &result);
    return result;
}

static napi_value stringValue(napi_env env, NSString *value) {
    napi_value result;
    const char *utf8 = value.UTF8String;
    napi_create_string_utf8(env, utf8 == nullptr ? "" : utf8, NAPI_AUTO_LENGTH, &result);
    return result;
}

static NSString *readString(napi_env env, napi_value value) {
    napi_valuetype type;
    if (napi_typeof(env, value, &type) != napi_ok || type != napi_string) return nil;
    size_t length;
    napi_get_value_string_utf8(env, value, nullptr, 0, &length);
    NSMutableData *buffer = [NSMutableData dataWithLength:length + 1];
    napi_get_value_string_utf8(env, value, (char *)buffer.mutableBytes, buffer.length, &length);
    return [[NSString alloc] initWithBytes:buffer.bytes length:length encoding:NSUTF8StringEncoding];
}

static napi_value dataValue(napi_env env, NSData *data) {
    napi_value result;
    napi_create_buffer_copy(env, data.length, data.bytes, nullptr, &result);
    return result;
}

static napi_value changeCount(napi_env env, napi_callback_info info) {
    return numberValue(env, NSPasteboard.generalPasteboard.changeCount);
}

static napi_value readClipboard(napi_env env, napi_callback_info info) {
    @autoreleasepool {
        NSPasteboard *board = NSPasteboard.generalPasteboard;
        NSInteger count = board.changeCount;
        napi_value result, items, paths, concealed, preview;
        napi_create_object(env, &result);
        napi_create_array(env, &items);
        napi_create_array(env, &paths);
        bool hidden = [board.types containsObject:@"org.nspasteboard.Concealed"];
        for (NSPasteboardItem *item in board.pasteboardItems) hidden |= [item.types containsObject:@"org.nspasteboard.Concealed"];
        napi_get_boolean(env, hidden, &concealed);
        napi_get_null(env, &preview);
        NSString *text = @"";
        if (!hidden) {
            // 超限时整条拒绝，绝不静默截断复杂内容。
            const NSUInteger maxBytes = 128 * 1024 * 1024;
            NSUInteger total = 0;
            uint32_t index = 0;
            for (NSPasteboardItem *item in board.pasteboardItems) {
                napi_value itemValue, representations;
                napi_create_object(env, &itemValue);
                napi_create_array(env, &representations);
                uint32_t repIndex = 0;
                for (NSString *type in item.types) {
                    NSData *data = [item dataForType:type];
                    if (data == nil) {
                        if ([type hasPrefix:@"org.nspasteboard."]) continue;
                        return fail(env, "部分剪贴板格式尚未提供数据，请等待原应用完成复制后重试。");
                    }
                    total += data.length;
                    if (total > maxBytes) return fail(env, "剪贴板原始格式超过 128 MB，本条未保存；可以改为复制原文件。");
                    napi_value representation;
                    napi_create_object(env, &representation);
                    napi_set_named_property(env, representation, "type", stringValue(env, type));
                    napi_set_named_property(env, representation, "data", dataValue(env, data));
                    napi_set_element(env, representations, repIndex++, representation);
                }
                napi_set_named_property(env, itemValue, "representations", representations);
                napi_set_element(env, items, index++, itemValue);
                NSString *plain = [item stringForType:NSPasteboardTypeString];
                if (plain != nil) text = text.length == 0 ? plain : [text stringByAppendingFormat:@"\n%@", plain];
            }
            NSArray<NSURL *> *urls = [board readObjectsForClasses:@[NSURL.class] options:@{NSPasteboardURLReadingFileURLsOnlyKey: @YES}];
            NSMutableOrderedSet<NSString *> *filePaths = [NSMutableOrderedSet orderedSet];
            for (NSURL *url in urls) if (url.isFileURL && url.path.length > 0) [filePaths addObject:url.path];
            // 兼容只提供旧版文件列表的应用。
            if (filePaths.count == 0) {
                id filenames = [board propertyListForType:@"NSFilenamesPboardType"];
                if ([filenames isKindOfClass:NSArray.class]) {
                    for (id name in filenames) if ([name isKindOfClass:NSString.class] && [name isAbsolutePath]) [filePaths addObject:name];
                }
            }
            uint32_t pathIndex = 0;
            for (NSString *path in filePaths) napi_set_element(env, paths, pathIndex++, stringValue(env, path));
            // 拖拽承诺文件必须先由来源应用落盘，不能保存一个失效的承诺。
            if (filePaths.count == 0 && ([board.types containsObject:@"com.apple.pasteboard.promised-file-url"] ||
                [board.types containsObject:@"NSFilesPromisePboardType"])) {
                return fail(env, "文件尚未保存到本机，请先在 Finder 中复制实际文件。");
            }
            // 文件优先保存本体；位图预览不替代原始数据表示。
            if (filePaths.count == 0) {
                for (NSString *type in @[NSPasteboardTypePNG, NSPasteboardTypeTIFF, @"public.jpeg"]) {
                    NSData *data = [board dataForType:type];
                    if (data == nil) continue;
                    NSBitmapImageRep *bitmap = [NSBitmapImageRep imageRepWithData:data];
                    if (bitmap == nil) continue;
                    NSData *png = [bitmap representationUsingType:NSBitmapImageFileTypePNG properties:@{}];
                    if (png == nil || png.length > maxBytes) continue;
                    napi_create_object(env, &preview);
                    napi_set_named_property(env, preview, "bytes", dataValue(env, png));
                    napi_set_named_property(env, preview, "width", numberValue(env, bitmap.pixelsWide));
                    napi_set_named_property(env, preview, "height", numberValue(env, bitmap.pixelsHigh));
                    break;
                }
            }
        }
        if (board.changeCount != count) return fail(env, "读取过程中剪贴板已更新，将在下次复制时重新记录。");
        napi_set_named_property(env, result, "changeCount", numberValue(env, count));
        napi_set_named_property(env, result, "concealed", concealed);
        napi_set_named_property(env, result, "items", items);
        napi_set_named_property(env, result, "filePaths", paths);
        napi_set_named_property(env, result, "text", stringValue(env, text));
        napi_set_named_property(env, result, "preview", preview);
        return result;
    }
}

// 先准备完整项目列表，再一次性替换剪贴板，保留多项目边界。
static napi_value writeClipboard(napi_env env, napi_callback_info info) {
    @autoreleasepool {
        size_t argc = 1;
        napi_value value;
        bool isArray = false;
        napi_get_cb_info(env, info, &argc, &value, nullptr, nullptr);
        if (argc != 1 || napi_is_array(env, value, &isArray) != napi_ok || !isArray) return fail(env, "原始格式数据无效。");
        uint32_t length;
        napi_get_array_length(env, value, &length);
        NSMutableArray<NSPasteboardItem *> *objects = [NSMutableArray array];
        for (uint32_t i = 0; i < length; i++) {
            napi_value item, reps;
            napi_get_element(env, value, i, &item);
            napi_get_named_property(env, item, "representations", &reps);
            if (napi_is_array(env, reps, &isArray) != napi_ok || !isArray) return fail(env, "原始格式项目无效。");
            uint32_t repCount;
            napi_get_array_length(env, reps, &repCount);
            NSPasteboardItem *object = [[NSPasteboardItem alloc] init];
            for (uint32_t r = 0; r < repCount; r++) {
                napi_value rep, typeValue, data;
                napi_get_element(env, reps, r, &rep);
                napi_get_named_property(env, rep, "type", &typeValue);
                napi_get_named_property(env, rep, "data", &data);
                NSString *type = readString(env, typeValue);
                bool isBuffer = false;
                void *bytes;
                size_t size;
                if (type.length == 0 || napi_is_buffer(env, data, &isBuffer) != napi_ok || !isBuffer ||
                    napi_get_buffer_info(env, data, &bytes, &size) != napi_ok) return fail(env, "原始格式二进制数据无效。");
                if (![object setData:[NSData dataWithBytes:bytes length:size] forType:type]) return fail(env, "无法还原剪贴板原始格式。");
            }
            if (repCount > 0) [objects addObject:object];
        }
        NSPasteboard *board = NSPasteboard.generalPasteboard;
        [board clearContents];
        if (objects.count > 0 && ![board writeObjects:objects]) return fail(env, "无法写回剪贴板原始格式。");
        return numberValue(env, board.changeCount);
    }
}

// 文件使用标准 macOS 文件 URL，Finder 和办公应用可直接接收。
static napi_value writeFiles(napi_env env, napi_callback_info info) {
    @autoreleasepool {
        size_t argc = 1;
        napi_value value;
        bool isArray = false;
        napi_get_cb_info(env, info, &argc, &value, nullptr, nullptr);
        if (argc != 1 || napi_is_array(env, value, &isArray) != napi_ok || !isArray) return fail(env, "文件列表无效。");
        uint32_t length;
        napi_get_array_length(env, value, &length);
        NSMutableArray<NSURL *> *urls = [NSMutableArray array];
        for (uint32_t i = 0; i < length; i++) {
            napi_value pathValue;
            napi_get_element(env, value, i, &pathValue);
            NSString *path = readString(env, pathValue);
            if (path == nil || !path.isAbsolutePath || ![NSFileManager.defaultManager fileExistsAtPath:path]) return fail(env, "历史文件副本已不存在，请重新复制原文件。");
            [urls addObject:[NSURL fileURLWithPath:path]];
        }
        if (urls.count == 0) return fail(env, "没有可以粘贴的文件。");
        NSPasteboard *board = NSPasteboard.generalPasteboard;
        [board clearContents];
        if (![board writeObjects:urls]) return fail(env, "无法将文件写入剪贴板。");
        return numberValue(env, board.changeCount);
    }
}

static napi_value initialize(napi_env env, napi_value exports) {
    const napi_property_descriptor properties[] = {
        {"read", nullptr, readClipboard, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"write", nullptr, writeClipboard, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"writeFiles", nullptr, writeFiles, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"changeCount", nullptr, changeCount, nullptr, nullptr, nullptr, napi_default, nullptr}
    };
    napi_define_properties(env, exports, sizeof(properties) / sizeof(properties[0]), properties);
    return exports;
}

NAPI_MODULE(NODE_GYP_MODULE_NAME, initialize)
