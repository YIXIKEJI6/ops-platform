import assert from "node:assert/strict";
import test from "node:test";
import { emptyWorkspace } from "../src/domain/model.ts";
import { recordSshSnapshot } from "../server/import-ssh-snapshot.ts";
import {
  checkPersonalWecom,
  pendingPersonalNoticeReason,
  personalChannelAllowed,
} from "../server/channels.ts";
import { personalSetup } from "../src/domain/access-checklist.ts";
import { escalate, observe } from "../server/rules.ts";

const person = {
  id: "p",
  name: "测试",
  owner: "本人",
  backup: "",
  personal: true,
};
const cfg = {
  projects: [person],
  contacts: { 本人: {} },
  ecs: [{ project: "p", region: "cn-shanghai", instances: ["i-test"] }],
};
test("SSH 镜像盘点按不可变 ID 对齐容器，区分退出容器、镜像大小和释放空间", () => {
  const now = Date.now(),
    hash = "a".repeat(64),
    image = "sha256:" + hash;
  const make = (state, id) => ({
    id: id.repeat(64),
    name: id,
    state,
    imageId: image,
    imageRef: "demo:v1",
  });
  const raw = {
    instanceId: "i-test",
    region: "cn-shanghai",
    system: "Linux",
    vendor: "Alibaba Cloud",
    observedAt: now,
    vcpu: 2,
    uptimeSeconds: 50,
    memoryKiB: 1024,
    rootDiskKiB: 1024,
    samples: [{ at: now, cpu: 5, mem: 10, disk: 15 }],
    operatingSystem: "Linux",
    kernel: "6.1",
    runningContainers: 1,
    docker: {
      at: now,
      engine: "26",
      images: [{ id: image, tags: ["demo:v1"], size: 1048576 }],
      containers: [make("running", "c"), make("exited", "d")],
    },
  };
  const s = emptyWorkspace(now);
  assert.throws(
    () =>
      recordSshSnapshot(
        s,
        cfg,
        "p",
        { ...raw, docker: { ...raw.docker, images: [] } },
        now,
      ),
    /引用/,
  );
  assert.equal(s.resources.length, 0);
  recordSshSnapshot(s, cfg, "p", raw, now);
  recordSshSnapshot(s, cfg, "p", raw, now);
  assert.equal(s.resources.filter((r) => r.group === "容器清单").length, 2);
  const im = s.resources.find((r) => r.group === "镜像清单");
  assert.equal(im.checks.image.running, 1);
  assert.equal(im.checks.image.bytes, null);
  assert.equal(im.checks.image.deployments, null);
  assert.equal(new Map(im.fields).get("引用容器"), "1 运行 · 1 其他");
  assert.equal(s.runs.filter((r) => r.name === "Docker 只读盘点").length, 1);
});

test("个人模式仅向本人排队，超时也不会通知空后备", () => {
  const now = Date.now(),
    s = emptyWorkspace(now);
  observe(
    s,
    "live",
    person,
    {
      project: "p",
      target: "t",
      rule: "可用性",
      title: "测试",
      level: "紧急",
      eventId: "e",
      observedAt: now,
      status: "异常",
      detail: "测试",
    },
    { key: 15, urgent: 5 },
    now,
  );
  const a = s.incidents[0];
  a.awaitingDispatch = false;
  escalate(s, "live", now + 3600000);
  assert.deepEqual(
    a.notices.map((n) => [n.person, n.channel]),
    [["本人", "企业微信"]],
  );
});

test("个人双渠道独立等待配置并恢复，只发送仍在队列中的本人通知", () => {
  const settings = structuredClone(cfg);
  settings.contacts["本人"].phone = "13000000000";
  const channels = ["企业微信", "语音电话"];
  const s = emptyWorkspace();
  const now = Date.now();
  observe(s, "live", person, {
    project: person.id, target: "测试服务", rule: "可用性", title: "服务异常",
    level: "关键", observedAt: now, status: "异常", detail: "隔离测试",
  }, { key: 15, urgent: 5, channels: { key: channels, urgent: channels } }, now);
  const a = s.incidents[0];
  const [message, call] = a.notices;
  assert.deepEqual(a.notices.map((n) => n.channel), channels);
  const wait = (n, ready) => pendingPersonalNoticeReason(settings, a, n, {
    ready, detail: ready ? "已就绪" : "待添加企业可信 IP（60020）",
  });
  const keys = ["OPS_VOICE_KEY_ID", "OPS_VOICE_KEY_SECRET", "OPS_VOICE_TTS_CODE"];
  const old = keys.map((key) => process.env[key]);
  try {
    keys.forEach((key) => delete process.env[key]);
    assert.match(wait(message, false), /60020/);
    assert.match(wait(call, true), /语音模板/);
    assert.equal(wait(message, true), "");
    keys.forEach((key) => { process.env[key] = "fixture"; });
    assert.equal(wait(call, false), "");
    assert.match(wait({ ...call, person: "其他人" }, true), /接收身份/);
    delete settings.contacts["本人"].phone;
    assert.match(wait(call, true), /接收号码/);
    assert.equal(wait({ ...call, status: "待核对" }, false), "");
    assert.equal(a.notices.length, 2);
  } finally {
    keys.forEach((key, i) => {
      if (old[i] === undefined) delete process.env[key];
      else process.env[key] = old[i];
    });
  }
});

test("停用电话后，当前个人配置同时限制旧告警排队和失败兜底", () => {
  const c = structuredClone(cfg);
  c.notificationChannels = { key: ["企业微信"], urgent: ["企业微信"] };
  for (const level of ["关键", "紧急"]) {
    const a = { project: person.id, level, channelRules: { urgent: ["语音电话"] } };
    assert.equal(personalChannelAllowed(c, a, "企业微信"), true);
    assert.equal(personalChannelAllowed(c, a, "语音电话"), false);
  }
  const snapshot = {
    data: { resources: [] },
    station: {
      personalVoiceEnabled: false, phone: "未配置",
      personalWecom: { agentId: "7", mobileKnown: true, ready: false, needsTrustedIp: "192.0.2.1" },
    },
  };
  const setup = personalSetup(snapshot, person.id);
  assert.equal(setup.find((r) => r.title === "本人语音电话").value, "已停用");
  const steps = setup.find((r) => r.title === "本人企业微信").steps.join("\n");
  assert.match(steps, /AgentId 为 7/);
  assert.match(steps, /追加 192\.0\.2\.1/);
});

test("企微可信 IP 拒绝时不查手机号，放行后只解析指定本人", async () => {
  const keys = [
      "OPS_WECOM_CORP_ID",
      "OPS_WECOM_AGENT_ID",
      "OPS_WECOM_SECRET",
      "OPS_PERSONAL_WECOM_MOBILE",
    ],
    old = keys.map((k) => process.env[k]);
  let allowed = false,
    broadcast = false,
    lookups = 0;
  const c = structuredClone(cfg);
  const request = async (url, init) => {
    const path = new URL(url).pathname;
    if (path.endsWith("/gettoken"))
      return Response.json({
        errcode: 0,
        access_token: "fixture",
        expires_in: 7200,
      });
    if (path.endsWith("/agent/get"))
      return Response.json(
        allowed
          ? { errcode: 0, agentid: 7, close: 0 }
          : {
              errcode: 60020,
              errmsg: "not allow to access from your ip, from ip: 192.0.2.1",
            },
      );
    assert.ok(path.endsWith("/user/getuserid"));
    assert.equal(init.method, "POST");
    assert.deepEqual(JSON.parse(init.body), { mobile: "13000000000" });
    lookups++;
    return Response.json({
      errcode: 0,
      userid: broadcast ? "@all" : "own-member",
    });
  };
  try {
    keys.forEach(
      (k, i) =>
        (process.env[k] = ["ww-test", "7", "fixture-secret", "13000000000"][i]),
    );
    const blocked = await checkPersonalWecom(c, request);
    assert.equal(blocked.ready, false);
    assert.equal(blocked.needsTrustedIp, "192.0.2.1");
    assert.equal(lookups, 0);
    allowed = true;
    broadcast = true;
    assert.equal((await checkPersonalWecom(c, request)).ready, false);
    broadcast = false;
    assert.equal((await checkPersonalWecom(c, request)).ready, true);
    assert.equal(c.contacts["本人"].userId, "own-member");
  } finally {
    keys.forEach((k, i) =>
      old[i] === undefined ? delete process.env[k] : (process.env[k] = old[i]),
    );
  }
});
