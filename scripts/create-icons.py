"""生成本地应用图标和 macOS 模板菜单栏图标，无需额外依赖。"""
from pathlib import Path
import math
import struct
import zlib

ROOT = Path(__file__).resolve().parent.parent / 'resources'
ROOT.mkdir(exist_ok=True)


def rounded_rect(x, y, left, top, right, bottom, radius):
    """返回圆角矩形的有符号距离。"""
    dx = abs(x - (left + right) / 2) - (right - left) / 2 + radius
    dy = abs(y - (top + bottom) / 2) - (bottom - top) / 2 + radius
    return math.hypot(max(dx, 0), max(dy, 0)) + min(max(dx, dy), 0) - radius


def write_png(path, width, height, pixels):
    """使用标准 PNG 编码保存 RGBA 像素。"""
    def chunk(kind, data):
        return struct.pack('>I', len(data)) + kind + data + struct.pack('>I', zlib.crc32(kind + data))
    scanlines = b''.join(b'\x00' + pixels[row * width * 4:(row + 1) * width * 4] for row in range(height))
    path.write_bytes(b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', width, height, 8, 6, 0, 0, 0)) + chunk(b'IDAT', zlib.compress(scanlines)) + chunk(b'IEND', b''))


def create_tray(size, name):
    """模板图标只使用黑色和透明通道，跟随系统菜单栏明暗变化。"""
    pixels = bytearray()
    for y in range(size):
        for x in range(size):
            hits = 0
            for sy in range(4):
                for sx in range(4):
                    px, py = (x + (sx + .5) / 4) * 18 / size, (y + (sy + .5) / 4) * 18 / size
                    body = abs(rounded_rect(px, py, 3.5, 3, 14.5, 16, 1.8)) < .7
                    tab = rounded_rect(px, py, 6.3, 1.5, 11.7, 5.5, 1) < 0
                    line1 = rounded_rect(px, py, 6.3, 8, 11.7, 9.2, .4) < 0
                    line2 = rounded_rect(px, py, 6.3, 11.4, 10, 12.6, .4) < 0
                    hits += body or tab or line1 or line2
            pixels.extend((0, 0, 0, round(hits / 16 * 255)))
    write_png(ROOT / name, size, size, bytes(pixels))


def create_app_icon():
    """橙色渐变圆角底图与浅色剪贴板轮廓。"""
    size = 1024
    pixels = bytearray()
    for y in range(size):
        for x in range(size):
            distance = rounded_rect(x, y, 44, 44, 980, 980, 208)
            alpha = round(max(0, min(1, 1 - distance)) * 255)
            shade = y / size
            color = (round(196 - shade * 35), round(105 - shade * 27), round(48 - shade * 20))
            body = abs(rounded_rect(x, y, 295, 273, 729, 804, 63)) < 18
            tab = rounded_rect(x, y, 414, 209, 610, 331, 35) < 0
            line1 = rounded_rect(x, y, 389, 454, 635, 489, 16) < 0
            line2 = rounded_rect(x, y, 389, 561, 635, 596, 16) < 0
            line3 = rounded_rect(x, y, 389, 668, 548, 703, 16) < 0
            if body or tab or line1 or line2 or line3:
                color = (255, 238, 220)
            pixels.extend((*color, alpha))
    write_png(ROOT / 'icon.png', size, size, bytes(pixels))


create_tray(18, 'trayTemplate.png')
create_tray(36, 'trayTemplate@2x.png')
create_app_icon()
