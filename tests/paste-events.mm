#import <ApplicationServices/ApplicationServices.h>
#include <assert.h>

// 只记录事件，不向系统或任何真实应用发送按键。
struct PostedEvent {
    pid_t pid;
    CGEventType type;
    CGKeyCode key;
    CGEventFlags flags;
};
static PostedEvent events[400];
static int eventCount = 0;
static void recordPost(CGEventTapLocation location, CGEventRef event) {
    assert(eventCount < 400);
    events[eventCount++] = { (pid_t)location, CGEventGetType(event),
        (CGKeyCode)CGEventGetIntegerValueField(event, kCGKeyboardEventKeycode), CGEventGetFlags(event) };
}
#define CGEventPost recordPost
#include "../native/paste-events.h"
#undef CGEventPost

int main() {
    // 交替切换目标并反复粘贴，确保不残留上次进程或不完整的按键状态。
    for (int index = 0; index < 100; index++) {
        const pid_t pid = 12345 + index;
        assert(postPasteEvents(pid));
        const PostedEvent commandDown = events[index * 4], down = events[index * 4 + 1];
        const PostedEvent up = events[index * 4 + 2], commandUp = events[index * 4 + 3];
        assert(commandDown.key == 55 && commandDown.type == kCGEventFlagsChanged);
        assert(down.type == kCGEventKeyDown && up.type == kCGEventKeyUp);
        assert(down.key == 9 && up.key == 9);
        assert(commandUp.key == 55 && commandUp.type == kCGEventFlagsChanged && commandUp.flags == 0);
        assert(down.pid == kCGSessionEventTap && up.pid == kCGSessionEventTap);
        assert(down.flags == kCGEventFlagMaskCommand && up.flags == kCGEventFlagMaskCommand);
    }
    assert(eventCount == 400);
    return 0;
}
