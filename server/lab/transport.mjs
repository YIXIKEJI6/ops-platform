// 此文件仅在隔离进程使用 --import 显式载入。测试机上的云及通知 API 全部投递到本轮回环接收器。
const real = globalThis.fetch,
  endpoint = process.env.OPS_LAB_TRANSPORT;
if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(endpoint ?? ""))
  throw Error("联调传输必须绑定本次回环地址");
if (process.env.OPS_LAB_BOT_SOCKET) {
  const address = process.env.OPS_LAB_BOT_SOCKET, Native = globalThis.WebSocket;
  if (!/^ws:\/\/127\.0\.0\.1:\d+$/.test(address)) throw Error("联调机器人必须位于回环地址");
  globalThis.WebSocket = class extends Native {
    constructor(url) {
      if (url !== "wss://openws.work.weixin.qq.com") throw Error("未登记的联调机器人通道");
      super(address);
    }
  };
}
globalThis.fetch = (input, options = {}) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (
    [
      "qyapi.weixin.qq.com",
      "dyvmsapi.aliyuncs.com",
      "sts.aliyuncs.com",
      "ecs.cn-hangzhou.aliyuncs.com",
      "metrics.cn-hangzhou.aliyuncs.com",
      "business.aliyuncs.com",
    ].includes(url.hostname)
  ) {
    const uri = new URL(endpoint + "/provider/" + url.hostname + url.pathname);
    uri.search = url.search;
    return real(uri, {
      ...options,
      headers: { ...options.headers, "x-lab-transport": "fixture" },
    });
  }
  if (url.hostname !== "127.0.0.1" && url.hostname !== "localhost")
    throw Error("隔离联调不允许外网通知或云 API");
  return real(input, options);
};
