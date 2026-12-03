"""
MirrorHub 本地 WebSocket 自动化调用示例（同时演示来喜兼容接口与原生接口）。

依赖安装：
    pip install websockets
运行前提：
    先启动 MirrorHub 桌面端，并连接至少一台安卓设备。
"""

import asyncio
import json
import websockets

WS_URL = "ws://127.0.0.1:22221/"


async def call(ws, payload: dict) -> dict:
    await ws.send(json.dumps(payload, ensure_ascii=False))
    raw = await ws.recv()
    return json.loads(raw)


async def main():
    async with websockets.connect(WS_URL) as ws:
        # 1. 使用来喜兼容别名获取全部在线设备
        info = await call(ws, {"id": 1, "action": "AllInfo"})
        print("设备列表:", json.dumps(info, ensure_ascii=False, indent=2))

        devices = [
            d["serial"]
            for d in info.get("data", {}).get("devices", [])
            if d.get("state") == "device"
        ]
        if not devices:
            print("未检测到在线设备，示例结束。")
            return

        # 2. 开启所有设备的低码率预览投屏
        print("开启投屏:", await call(ws, {"id": 2, "action": "StartMirror", "devices": "all", "profile": "thumb"}))
        await asyncio.sleep(2)

        # 3. 批量向上滑屏（归一化坐标 0~1，自动兼容不同屏幕分辨率）
        print(
            "群控滑屏:",
            await call(
                ws,
                {
                    "id": 3,
                    "action": "Swipe",
                    "devices": "all",
                    "x1": 0.5,
                    "y1": 0.78,
                    "x2": 0.5,
                    "y2": 0.25,
                    "duration": 300,
                },
            ),
        )

        # 4. 批量发送中文文本（走控制通道剪贴板注入）
        print(
            "群发文本:",
            await call(
                ws,
                {
                    "id": 4,
                    "action": "SendKeys",
                    "comm": {"deviceIds": "all", "content": "你好 MirrorHub 群控！"},
                },
            ),
        )


if __name__ == "__main__":
    asyncio.run(main())
