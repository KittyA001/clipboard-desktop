#pragma once
#import <ApplicationServices/ApplicationServices.h>

// 调用前由主进程校验目标焦点，通过会话事件流投递完整的粘贴快捷键。
static bool postPasteEvents(pid_t pid) {
    CGEventSourceRef source = CGEventSourceCreate(kCGEventSourceStatePrivate);
    if (source == nullptr) return false;
    CGEventRef events[4] = {
        CGEventCreateKeyboardEvent(source, 55, true),
        CGEventCreateKeyboardEvent(source, 9, true),
        CGEventCreateKeyboardEvent(source, 9, false),
        CGEventCreateKeyboardEvent(source, 55, false)
    };
    bool created = true;
    for (int index = 0; index < 4; index++) created = created && events[index] != nullptr;
    if (created) {
        CGEventSetType(events[0], kCGEventFlagsChanged);
        CGEventSetType(events[3], kCGEventFlagsChanged);
        // 完整发送修饰键序列，兼容需要真实 Command 状态转换的输入框。
        for (int index = 0; index < 4; index++) {
            CGEventSetFlags(events[index], index == 3 ? 0 : kCGEventFlagMaskCommand);
            CGEventPost(kCGSessionEventTap, events[index]);
        }
    }
    for (int index = 0; index < 4; index++) if (events[index] != nullptr) CFRelease(events[index]);
    CFRelease(source);
    return created;
}
