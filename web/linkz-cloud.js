/* ============================================================
 * LinkZ 云端同步引擎
 * ------------------------------------------------------------
 * 目标：手机 / 电脑共用同一份数据（存在云端表 linkz_items）。
 *
 * 设计要点：
 *  1. 不改动任何既有 localStorage 键名，新增独立键 linkz_sync_state
 *     保存同步元数据（每个条目最后同步版本号、待上传标记、墓碑）。
 *  2. 不改动既有记录结构：云端 payload 存完整记录 JSON，冲突裁决
 *     完全依赖独立的 client_updated_at 时间戳（后写者胜）。
 *  3. 删除以墓碑（deleted=true）传播，删除后本机不再保留记录正文。
 *  4. API Key、API 地址属于本机敏感配置，不参与云端同步。
 *  5. 本地读写函数做「包装」而非改名，调用方零改动。
 * ============================================================ */
(function () {
  "use strict";

  /* ---------------- 配置 ---------------- */
  var CFG = window.LINKZ_CLOUD_CONFIG || {};
  var TABLE = "linkz_items";
  var KEY_SYNC = "linkz_sync_state";      // 新键，不改动既有键名
  var KEY_RECORDS = "opportunity_cost_records";
  var KEY_INCOME = "income_records";
  var KEY_SETTINGS = "linkz_settings";
  // 仅同步这些设置字段；apiKey / apiBase 属本机敏感配置，不上云
  // budget 是 settings 内的嵌套配置，不新增任何数据表
  var SETTINGS_FIELDS = ["budgetCents", "coffeePriceCents", "coffeePerWeek", "budget", "costUnits", "rigidMerchants", "goals"];
  var DEFAULT_BUDGET = { defaultBudget: 120000, monthlyBudget: {}, monthlyIncome: {}, savingsGoal: 80000 };
  var DEFAULT_COST_UNITS = { mealCents: 1500, milkTeaCents: 1800 };
  function syncSettingDefault(f) {
    if (f === "budget") return DEFAULT_BUDGET;
    if (f === "costUnits") return DEFAULT_COST_UNITS;
    if (f === "rigidMerchants") return {};
    if (f === "goals") return [];
    return 0;
  }
  function sameSettingValue(f, a, b) {
    if ((f === "budget" || f === "costUnits" || f === "rigidMerchants" || f === "goals") && a && b && typeof a === "object" && typeof b === "object") {
      return JSON.stringify(a) === JSON.stringify(b);
    }
    return a === b;
  }

  var client = null;
  var state = loadState();
  var SUPPRESS = 0;          // 应用云端数据时抑制「本地变更」钩子
  var syncing = false;
  var timer = null;
  var booted = false;

  /* ---------------- 同步状态存取 ---------------- */
  function loadState() {
    var def = { v: 1, ts: {}, dirty: {}, lastSyncAt: 0, account: "" };
    try {
      var raw = localStorage.getItem(KEY_SYNC);
      if (!raw) return def;
      var o = JSON.parse(raw);
      if (!o || typeof o !== "object") return def;
      return {
        v: 1,
        ts: o.ts && typeof o.ts === "object" ? o.ts : {},
        dirty: o.dirty && typeof o.dirty === "object" ? o.dirty : {},
        lastSyncAt: o.lastSyncAt || 0,
        account: typeof o.account === "string" ? o.account : ""
      };
    } catch (e) {
      return def;
    }
  }
  function saveState() {
    try { localStorage.setItem(KEY_SYNC, JSON.stringify(state)); } catch (e) {}
  }

  function readJson(key, fallback) {
    try {
      var raw = localStorage.getItem(key);
      if (!raw) return fallback;
      var v = JSON.parse(raw);
      return v === null || v === undefined ? fallback : v;
    } catch (e) { return fallback; }
  }

  /* ---------------- 条目键名 ---------------- */
  function keyOf(kind, id) { return kind + ":" + id; }
  function kindOfKey(key) {
    if (key === "settings") return "settings";
    var i = key.indexOf(":");
    return i > 0 ? key.slice(0, i) : "expense";
  }
  // 从 item_key（形如 expense:<id>）还原记录 id，作为 payload 缺失时的兜底
  function idFromKey(key) {
    if (typeof key !== "string") return null;
    var i = key.indexOf(":");
    return i >= 0 ? key.slice(i + 1) : null;
  }

  function pickSyncSettings(s) {
    var out = {};
    SETTINGS_FIELDS.forEach(function (f) { out[f] = (s && s[f] !== undefined) ? s[f] : syncSettingDefault(f); });
    return out;
  }

  /* ---------------- 本地快照 ---------------- */
  function buildLocalMap() {
    var map = new Map();

    var expenses = readJson(KEY_RECORDS, []);
    if (Object.prototype.toString.call(expenses) === "[object Array]") {
      if (typeof window.sortRecordsNewestFirst === "function") expenses = window.sortRecordsNewestFirst(expenses);
      expenses.forEach(function (r) {
        if (r && r.id) map.set(keyOf("expense", r.id), { kind: "expense", payload: r, del: false });
      });
    }
    var incomes = readJson(KEY_INCOME, []);
    if (Object.prototype.toString.call(incomes) === "[object Array]") {
      incomes.forEach(function (r) {
        if (r && r.id) map.set(keyOf("income", r.id), { kind: "income", payload: r, del: false });
      });
    }
    map.set("settings", { kind: "settings", payload: pickSyncSettings(readJson(KEY_SETTINGS, {})), del: false });

    // 墓碑：本地已删除、尚未（或已经）上传云端的条目
    Object.keys(state.dirty).forEach(function (k) {
      var d = state.dirty[k];
      if (d && d.del) {
        map.set(k, { kind: d.kind || kindOfKey(k), payload: d.payload || {}, del: true });
      }
    });
    return map;
  }

  /* ---------------- 应用云端条目到本地 ---------------- */
  function applyRemote(row) {
    SUPPRESS++;
    try {
      if (row.kind === "expense" || row.kind === "income") {
        var key = row.kind === "expense" ? KEY_RECORDS : KEY_INCOME;
        var arr = readJson(key, []);
        if (Object.prototype.toString.call(arr) !== "[object Array]") arr = [];
        var pid = (row.payload && row.payload.id) || idFromKey(row.item_key);
        var idx = -1;
        for (var i = 0; i < arr.length; i++) { if (arr[i] && arr[i].id === pid) { idx = i; break; } }
        if (row.deleted) {
          if (idx >= 0) { arr.splice(idx, 1); saveByKey(key, arr); }
        } else {
          if (!pid) return;
          if (idx >= 0) arr[idx] = row.payload; else arr.push(row.payload);
          if (row.kind === "expense" && typeof window.sortRecordsNewestFirst === "function") {
            arr = window.sortRecordsNewestFirst(arr);
          }
          saveByKey(key, arr);
        }
      } else if (row.kind === "settings") {
        if (row.deleted || !row.payload) return;
        var s = readJson(KEY_SETTINGS, {});
        if (!s || typeof s !== "object") s = {};
        var changed = false;
        SETTINGS_FIELDS.forEach(function (f) {
          if (row.payload[f] !== undefined && !sameSettingValue(f, s[f], row.payload[f])) { s[f] = row.payload[f]; changed = true; }
        });
        if (changed) saveSettings(s);
      }
    } catch (e) {
      console.warn("[cloud] 应用云端数据失败", e);
    } finally {
      SUPPRESS--;
    }
  }

  function saveByKey(key, arr) {
    try { localStorage.setItem(key, JSON.stringify(arr)); } catch (e) {}
  }
  function saveSettings(s) {
    if (typeof window.saveSettings === "function") { try { window.saveSettings(s); } catch (e) {} }
    else saveByKey(KEY_SETTINGS, s);
  }

  /* ---------------- 本地变更钩子（包装既有函数，不改名） ---------------- */
  function setDirty(key, kind, t, del, payload) {
    var cur = state.dirty[key];
    if (cur && cur.t >= t) return;
    state.dirty[key] = { t: t, del: !!del, kind: kind, payload: payload || {} };
    saveState();
    scheduleSync();
  }

  function diffSet(kind, prevArr, nextArr) {
    var now = Date.now();
    var prev = new Map();
    var next = new Map();
    (prevArr || []).forEach(function (r) { if (r && r.id) prev.set(r.id, r); });
    (nextArr || []).forEach(function (r) { if (r && r.id) next.set(r.id, r); });
    next.forEach(function (rec, id) {
      var p = prev.get(id);
      if (!p || JSON.stringify(p) !== JSON.stringify(rec)) {
        setDirty(keyOf(kind, id), kind, now, false, rec);
      }
    });
    prev.forEach(function (rec, id) {
      // 墓碑要带上原记录，接收端才能定位到要删的那一条
      if (!next.has(id)) setDirty(keyOf(kind, id), kind, now, true, rec);
    });
  }

  function installHooks() {
    if (typeof window.saveRecords === "function" && !window.saveRecords.__lzHooked) {
      var origRec = window.saveRecords;
      var hookRec = function (arr) {
        var prev = readJson(KEY_RECORDS, []);
        origRec(arr);
        if (SUPPRESS) return;
        diffSet("expense", prev, arr || []);
      };
      hookRec.__lzHooked = true;
      window.saveRecords = hookRec;
    }
    if (typeof window.saveIncomeRecords === "function" && !window.saveIncomeRecords.__lzHooked) {
      var origInc = window.saveIncomeRecords;
      var hookInc = function (arr) {
        var prev = readJson(KEY_INCOME, []);
        origInc(arr);
        if (SUPPRESS) return;
        diffSet("income", prev, arr || []);
      };
      hookInc.__lzHooked = true;
      window.saveIncomeRecords = hookInc;
    }
    if (typeof window.saveSettings === "function" && !window.saveSettings.__lzHooked) {
      var origSet = window.saveSettings;
      var hookSet = function (s) {
        var prev = readJson(KEY_SETTINGS, {});
        origSet(s);
        if (SUPPRESS) return;
        var a = pickSyncSettings(prev), b = pickSyncSettings(s);
        if (JSON.stringify(a) !== JSON.stringify(b)) setDirty("settings", "settings", Date.now(), false, b);
      };
      hookSet.__lzHooked = true;
      window.saveSettings = hookSet;
    }
  }

  /* ---------------- 云端读写 ---------------- */
  function mkRow(key, kind, payload, deleted, t) {
    return {
      item_key: key,
      kind: kind,
      payload: payload || {},
      deleted: !!deleted,
      client_updated_at: t
    };
  }

  function writeRows(rows) {
    // 首选批量 upsert；失败则逐条降级（存在则更新，不存在则插入）
    return client.database
      .from(TABLE)
      .upsert(rows, { onConflict: "owner_id,item_key", defaultToNull: false })
      .then(function (res) {
        if (res && res.error) throw res.error;
        return true;
      })
      .catch(function (err) {
        return rows.reduce(function (chain, r) {
          return chain.then(function () {
            return client.database.from(TABLE).select("id").eq("item_key", r.item_key).then(function (sel) {
              if (sel && sel.error) throw sel.error;
              if (sel && sel.data && sel.data.length) {
                return client.database.from(TABLE).update({
                  kind: r.kind, payload: r.payload, deleted: r.deleted, client_updated_at: r.client_updated_at
                }).eq("item_key", r.item_key).then(function (up) {
                  if (up && up.error) throw up.error;
                  return true;
                });
              }
              return client.database.from(TABLE).insert(r, { defaultToNull: false }).then(function (ins) {
                if (ins && ins.error) throw ins.error;
                return true;
              });
            });
          });
        }, Promise.resolve());
      });
  }

  /* ---------------- 主同步流程 ---------------- */
  function syncNow(opts) {
    opts = opts || {};
    if (!client) return Promise.resolve({ ok: false, msg: "云服务未初始化" });
    if (syncing) return Promise.resolve({ ok: false, msg: "正在同步中" });

    return client.auth.getSession().then(function (sess) {
      if (sess && sess.error) return { ok: false, msg: (sess.error && sess.error.message) || "登录状态异常" };
      if (!sess || !sess.data) return { ok: false, msg: "未登录" };

      syncing = true;
      setStatus("同步中…", "");
      return client.database.from(TABLE).select("*").then(function (res) {
        if (res && res.error) throw res.error;
        var rows = (res && res.data) || [];
        var cloudMap = new Map();
        rows.forEach(function (r) { if (r && r.item_key) cloudMap.set(r.item_key, r); });
        var localMap = buildLocalMap();

        var keys = new Set();
        localMap.forEach(function (_, k) { keys.add(k); });
        cloudMap.forEach(function (_, k) { keys.add(k); });

        var pushes = [];
        var applied = 0;
        var now = Date.now();

        keys.forEach(function (key) {
          var local = localMap.get(key);
          var row = cloudMap.get(key);
          var dirty = state.dirty[key];
          var knownTs = (typeof state.ts[key] === "number") ? state.ts[key] : null;
          var cloudT = row ? Number(row.client_updated_at || 0) : null;

          // 1) 本地是墓碑（已删除）
          if (local && local.del) {
            var lt = dirty ? dirty.t : (knownTs !== null ? knownTs : now);
            if (cloudT === null || lt > cloudT) {
              // 墓碑保留原记录正文，接收端据此定位并删除
              pushes.push(mkRow(key, local.kind, local.payload || {}, true, lt));
            } else {
              if (dirty) delete state.dirty[key];
              state.ts[key] = Math.max(knownTs === null ? 0 : knownTs, cloudT);
            }
            return;
          }

          // 2) 本地没有、云端有
          if (!local) {
            if (!row) return;
            if (row.deleted) {
              state.ts[key] = Math.max(knownTs === null ? 0 : knownTs, cloudT);
              return;
            }
            if (knownTs === null || knownTs < cloudT) {
              applyRemote(row);
              state.ts[key] = cloudT;
              applied++;
            }
            return;
          }

          // 3) 两边都有
          if (dirty) {
            if (cloudT === null || dirty.t > cloudT) {
              pushes.push(mkRow(key, local.kind, local.payload, false, dirty.t));
            } else if (cloudT > dirty.t) {
              applyRemote(row);
              state.ts[key] = cloudT;
              delete state.dirty[key];
              applied++;
            } else {
              state.ts[key] = cloudT;
              delete state.dirty[key];
            }
          } else {
            if (cloudT === null) {
              pushes.push(mkRow(key, local.kind, local.payload, false, knownTs !== null ? knownTs : now));
            } else if (knownTs === null || cloudT > knownTs) {
              applyRemote(row);
              state.ts[key] = cloudT;
              applied++;
            } else {
              state.ts[key] = Math.max(knownTs, cloudT);
            }
          }
        });

        if (!pushes.length) {
          state.lastSyncAt = Date.now();
          saveState();
          return { ok: true, applied: 0, pushed: 0 };
        }
        return writeRows(pushes).then(function () {
          pushes.forEach(function (p) {
            state.ts[p.item_key] = p.client_updated_at;
            delete state.dirty[p.item_key];
          });
          state.lastSyncAt = Date.now();
          saveState();
          return { ok: true, applied: applied, pushed: pushes.length };
        });
      }).then(function (r) {
        syncing = false;
        if (r && r.ok) {
          if (r.applied && typeof window.refreshAll === "function") { try { window.refreshAll(); } catch (e) {} }
          setStatus("已同步", "ok");
          renderMeta();
        }
        return r;
      }).catch(function (err) {
        syncing = false;
        var msg = (err && (err.message || err.error_description)) || "同步失败";
        setStatus("同步失败", "err");
        showMsg(msg);
        return { ok: false, msg: msg };
      });
    });
  }

  function scheduleSync(delay) {
    if (!client) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(function () {
      timer = null;
      syncNow();
    }, delay || 1500);
  }

  /* ============================================================
   * 界面
   * ============================================================ */
  var CSS = [
    ".lz-cloud-btn{background:var(--card2);border:1px solid var(--line);color:var(--txt);border-radius:8px;",
    "padding:8px 12px;font-size:14px;cursor:pointer;white-space:nowrap;font-family:inherit}",
    ".lz-cloud-btn:hover{border-color:var(--accent)}",
    ".lz-cloud-btn.on{border-color:var(--accent);color:var(--accent)}",
    ".lz-mask{position:fixed;inset:0;background:rgba(6,12,22,.72);display:none;z-index:200;",
    "align-items:center;justify-content:center;padding:16px}",
    ".lz-mask.show{display:flex}",
    ".lz-modal{background:var(--card);border:1px solid var(--line);border-radius:14px;width:100%;max-width:420px;",
    "box-shadow:var(--shadow);max-height:88vh;overflow:auto}",
    ".lz-head{display:flex;align-items:center;justify-content:space-between;padding:16px 18px;border-bottom:1px solid var(--line)}",
    ".lz-title{font-size:16px;font-weight:700}",
    ".lz-x{background:transparent;border:none;color:var(--sub);font-size:18px;cursor:pointer;padding:4px 8px;line-height:1}",
    ".lz-body{padding:18px}",
    ".lz-state{font-size:13px;color:var(--sub);margin-bottom:14px;padding:8px 10px;background:var(--card2);border-radius:8px}",
    ".lz-state.ok{color:var(--accent)}",
    ".lz-state.err{color:var(--danger)}",
    ".lz-tabs{display:flex;gap:6px;margin-bottom:14px;background:var(--card2);padding:4px;border-radius:8px}",
    ".lz-tab{flex:1;background:transparent;border:none;color:var(--sub);padding:8px;border-radius:6px;cursor:pointer;font-size:14px;font-family:inherit}",
    ".lz-tab.active{background:var(--card);color:var(--accent)}",
    ".lz-pane label{display:block;font-size:13px;color:var(--sub);margin:10px 0 4px}",
    ".lz-btn{width:100%;background:var(--accent);color:#06251c;border:none;border-radius:8px;padding:11px 16px;",
    "font-size:15px;font-weight:700;cursor:pointer;margin-top:12px;font-family:inherit}",
    ".lz-btn:hover{filter:brightness(1.08)}",
    ".lz-btn.ghost{background:transparent;color:var(--sub);border:1px solid var(--line);margin-top:8px;font-weight:500}",
    ".lz-hint{font-size:13px;color:var(--sub);line-height:1.6}",
    ".lz-acct{font-size:14px;margin-bottom:6px}",
    ".lz-meta{font-size:13px;color:var(--sub);margin-bottom:4px}",
    ".lz-msg{font-size:13px;margin-top:10px;color:var(--accent2);min-height:18px}",
    ".lz-msg.err{color:var(--danger)}",
    ".lz-msg.ok{color:var(--accent)}",
    ".lz-tip{font-size:12px;color:var(--sub);margin-top:14px;line-height:1.7;border-top:1px dashed var(--line);padding-top:12px}"
  ].join("");

  function el(id) { return document.getElementById(id); }

  function injectUI() {
    if (el("lzCloudMask")) return;
    var style = document.createElement("style");
    style.textContent = CSS;
    document.head.appendChild(style);

    var mask = document.createElement("div");
    mask.className = "lz-mask";
    mask.id = "lzCloudMask";
    mask.innerHTML =
      '<div class="lz-modal" role="dialog" aria-modal="true" aria-label="云端同步">' +
        '<div class="lz-head"><div class="lz-title">☁️ 云端同步</div>' +
        '<button type="button" class="lz-x" id="lzCloudClose" aria-label="关闭">✕</button></div>' +
        '<div class="lz-body">' +
          '<div class="lz-state" id="lzState">未登录</div>' +

          '<div id="lzOut">' +
            '<div class="lz-tabs">' +
              '<button type="button" class="lz-tab active" data-m="phone">手机号</button>' +
              '<button type="button" class="lz-tab" data-m="email">邮箱</button>' +
              '<button type="button" class="lz-tab" data-m="wechat">微信</button>' +
            '</div>' +
            '<div class="lz-pane" data-pane="phone">' +
              '<label for="lzPhone">手机号</label>' +
              '<input id="lzPhone" type="tel" inputmode="numeric" placeholder="13800138000" autocomplete="tel" autocapitalize="off" spellcheck="false">' +
              '<button type="button" class="lz-btn" id="lzPhoneSend">发送验证码</button>' +
              '<div id="lzPhoneStep2" style="display:none">' +
                '<label for="lzPhoneCode">短信验证码</label>' +
                '<input id="lzPhoneCode" inputmode="numeric" placeholder="6 位验证码" autocomplete="one-time-code">' +
                '<label for="lzPhonePwd" id="lzPhonePwdLabel" style="display:none">首次登录需要设置密码（至少 6 位）</label>' +
                '<input id="lzPhonePwd" type="password" placeholder="设置密码" autocomplete="new-password" style="display:none">' +
                '<button type="button" class="lz-btn" id="lzPhoneLogin">登录并同步</button>' +
              '</div>' +
            '</div>' +
            '<div class="lz-pane" data-pane="email" style="display:none">' +
              '<label for="lzEmail">邮箱</label>' +
              '<input id="lzEmail" type="email" placeholder="you@example.com" autocomplete="email" autocapitalize="off" spellcheck="false">' +
              '<button type="button" class="lz-btn" id="lzEmailSend">发送验证码</button>' +
              '<div id="lzEmailStep2" style="display:none">' +
                '<label for="lzEmailCode">邮件验证码</label>' +
                '<input id="lzEmailCode" inputmode="numeric" placeholder="6 位验证码" autocomplete="one-time-code">' +
                '<label for="lzEmailPwd" id="lzPwdLabel" style="display:none">首次登录需要设置密码（至少 6 位）</label>' +
                '<input id="lzEmailPwd" type="password" placeholder="设置密码" autocomplete="new-password" style="display:none">' +
                '<button type="button" class="lz-btn" id="lzEmailLogin">登录并同步</button>' +
              '</div>' +
            '</div>' +
            '<div class="lz-pane" data-pane="wechat" style="display:none">' +
              '<p class="lz-hint">用同一个微信账号登录，手机和电脑就能看到同一份数据。</p>' +
              '<button type="button" class="lz-btn" id="lzWechat">微信登录</button>' +
            '</div>' +
          '</div>' +

          '<div id="lzIn" style="display:none">' +
            '<div class="lz-acct">已登录：<b id="lzAccount">—</b></div>' +
            '<div class="lz-meta" id="lzMeta">尚未同步</div>' +
            '<button type="button" class="lz-btn" id="lzSyncNow">立即同步</button>' +
            '<button type="button" class="lz-btn ghost" id="lzSignOut">退出登录</button>' +
            '<div class="lz-tip">数据已保存到云端。换设备打开本页面并登录同一账号，即可看到全部记录；' +
              '本机的新增、修改、删除会自动上传。此设备的 API Key 不会上传。</div>' +
          '</div>' +

          '<div class="lz-msg" id="lzMsg"></div>' +
        '</div>' +
      '</div>';
    document.body.appendChild(mask);

    // 顶栏按钮
    var bar = document.querySelector(".topbar-actions");
    if (bar && !el("lzCloudBtn")) {
      var btn = document.createElement("button");
      btn.type = "button";
      btn.className = "lz-cloud-btn";
      btn.id = "lzCloudBtn";
      btn.textContent = "☁️ 云同步";
      btn.addEventListener("click", openModal);
      var anchor = el("btnSettings");
      if (anchor && anchor.parentNode === bar) bar.insertBefore(btn, anchor);
      else bar.appendChild(btn);
    }

    // 关闭
    el("lzCloudClose").addEventListener("click", closeModal);
    mask.addEventListener("click", function (e) { if (e.target === mask) closeModal(); });

    // Tab 切换
    mask.querySelectorAll(".lz-tab").forEach(function (t) {
      t.addEventListener("click", function () {
        mask.querySelectorAll(".lz-tab").forEach(function (x) { x.classList.toggle("active", x === t); });
        mask.querySelectorAll(".lz-pane").forEach(function (p) {
          p.style.display = p.dataset.pane === t.dataset.m ? "" : "none";
        });
        showMsg("");
      });
    });

    el("lzPhoneSend").addEventListener("click", sendPhoneOtp);
    el("lzPhoneLogin").addEventListener("click", doPhoneLogin);
    el("lzEmailSend").addEventListener("click", sendEmailOtp);
    el("lzEmailLogin").addEventListener("click", doEmailLogin);
    el("lzWechat").addEventListener("click", doWechat);
    el("lzSyncNow").addEventListener("click", function () {
      syncNow().then(function (r) {
        if (r && r.ok) showMsg("同步完成" + (r.pushed ? "，上传 " + r.pushed + " 条" : "") + (r.applied ? "，下载 " + r.applied + " 条" : ""), "ok");
      });
    });
    el("lzSignOut").addEventListener("click", signOut);
  }

  function openModal() { el("lzCloudMask").classList.add("show"); refreshLoginUI(); }
  function closeModal() { el("lzCloudMask").classList.remove("show"); }

  function setStatus(text, cls) {
    var s = el("lzState");
    if (!s) return;
    s.textContent = text;
    s.className = "lz-state" + (cls ? " " + cls : "");
  }
  function showMsg(text, cls) {
    var m = el("lzMsg");
    if (!m) return;
    m.textContent = text || "";
    m.className = "lz-msg" + (cls ? " " + cls : "");
  }
  function renderMeta() {
    var m = el("lzMeta");
    if (!m) return;
    if (!state.lastSyncAt) { m.textContent = "尚未同步"; return; }
    var d = new Date(state.lastSyncAt);
    function p(n) { return (n < 10 ? "0" : "") + n; }
    m.textContent = "上次同步：" + p(d.getHours()) + ":" + p(d.getMinutes()) + ":" + p(d.getSeconds());
  }

  function refreshLoginUI() {
    if (!client) return;
    client.auth.getSession().then(function (sess) {
      var on = !!(sess && sess.data);
      var out = el("lzOut"), into = el("lzIn");
      if (!out || !into) return;
      out.style.display = on ? "none" : "";
      into.style.display = on ? "" : "none";
      if (on) {
        var u = sess.data.user || {};
        var label = state.account || u.email || u.phone || u.name || u.id || "已登录";
        el("lzAccount").textContent = label;
        var b = el("lzCloudBtn");
        if (b) b.classList.add("on");
        setStatus("已登录 · 云端已连接", "ok");
        renderMeta();
        // 会话对象里没有邮箱/手机号，单独取一次用户信息补全展示
        if (!state.account) resolveAccount();
      } else {
        var b2 = el("lzCloudBtn");
        if (b2) b2.classList.remove("on");
        setStatus("未登录 · 数据仅保存在本机");
      }
    });
  }

  // 取用户资料用于展示（邮箱 / 手机号）
  function resolveAccount() {
    if (!client) return Promise.resolve(null);
    return client.auth.getUser().then(function (r) {
      if (r && r.error) return null;
      var u = (r && r.data) || {};
      var label = u.email || u.phone || u.name || u.id || null;
      if (!label) return null;
      state.account = label;
      saveState();
      var box = el("lzAccount");
      if (box) box.textContent = label;
      return label;
    }).catch(function () { return null; });
  }

  /* ---------------- 登录流程 ---------------- */
  var phoneCtx = null;   // {verificationId, isExistingUser}
  var emailCtx = null;

  function errText(e) {
    if (!e) return "操作失败";
    if (typeof e === "string") return e;
    return e.message || e.error_description || e.msg || "操作失败";
  }

  function sendPhoneOtp() {
    var v = (el("lzPhone").value || "").trim();
    if (!v) return showMsg("请输入手机号", "err");
    setStatus("发送中…");
    client.auth.sendOtp({ phone: v }).then(function (r) {
      if (r.error) { setStatus("发送失败", "err"); return showMsg(errText(r.error), "err"); }
      phoneCtx = { verificationId: r.data.verificationId, isExistingUser: r.data.isExistingUser };
      el("lzPhoneStep2").style.display = "";
      if (!r.data.isExistingUser) {
        el("lzPhonePwdLabel").style.display = "";
        el("lzPhonePwd").style.display = "";
      }
      setStatus("验证码已发送", "ok");
      showMsg(r.data.isExistingUser ? "请输入收到的短信验证码" : "首次登录，请设置密码后完成验证");
    });
  }

  function doPhoneLogin() {
    if (!phoneCtx) return showMsg("请先获取验证码", "err");
    var code = (el("lzPhoneCode").value || "").trim();
    if (!code) return showMsg("请输入验证码", "err");
    var phone = (el("lzPhone").value || "").trim();
    var pwd = (el("lzPhonePwd").value || "").trim();
    if (!phoneCtx.isExistingUser && pwd.length < 6) return showMsg("首次登录请设置至少 6 位密码", "err");
    setStatus("登录中…");
    client.auth.verifyOtp({
      verificationId: phoneCtx.verificationId,
      token: code,
      phone: phone,
      isExistingUser: phoneCtx.isExistingUser,
      password: phoneCtx.isExistingUser ? (pwd || randomPassword()) : pwd
    }).then(function (r) {
      if (r.error) { setStatus("登录失败", "err"); return showMsg(errText(r.error), "err"); }
      afterLogin();
    });
  }

  // 已有账号登录时服务端不校验密码，这里给一个随机值占位
  function randomPassword() {
    var s = "";
    var chars = "abcdefghijkmnpqrstuvwxyz23456789";
    try {
      var buf = new Uint8Array(12);
      crypto.getRandomValues(buf);
      for (var i = 0; i < buf.length; i++) s += chars[buf[i] % chars.length];
    } catch (e) {
      s = Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);
    }
    return s.slice(0, 12);
  }

  function sendEmailOtp() {
    var v = (el("lzEmail").value || "").trim();
    if (!v) return showMsg("请输入邮箱", "err");
    setStatus("发送中…");
    client.auth.sendOtp({ email: v }).then(function (r) {
      if (r.error) { setStatus("发送失败", "err"); return showMsg(errText(r.error), "err"); }
      emailCtx = { verificationId: r.data.verificationId, isExistingUser: r.data.isExistingUser };
      el("lzEmailStep2").style.display = "";
      if (!r.data.isExistingUser) {
        el("lzPwdLabel").style.display = "";
        el("lzEmailPwd").style.display = "";
      }
      setStatus("验证码已发送", "ok");
      showMsg(r.data.isExistingUser ? "请输入邮件验证码" : "首次登录，请设置密码后完成验证");
    });
  }

  function doEmailLogin() {
    if (!emailCtx) return showMsg("请先获取验证码", "err");
    var code = (el("lzEmailCode").value || "").trim();
    if (!code) return showMsg("请输入验证码", "err");
    var email = (el("lzEmail").value || "").trim();
    var pwd = (el("lzEmailPwd").value || "");
    if (!emailCtx.isExistingUser && pwd.length < 6) return showMsg("请设置至少 6 位的密码", "err");
    setStatus("登录中…");
    client.auth.verifyOtp({
      verificationId: emailCtx.verificationId,
      token: code,
      email: email,
      isExistingUser: emailCtx.isExistingUser,
      password: pwd
    }).then(function (r) {
      if (r.error) { setStatus("登录失败", "err"); return showMsg(errText(r.error), "err"); }
      afterLogin();
    });
  }

  function doWechat() {
    var u = new URL(location.href);
    u.searchParams.delete("code");
    u.searchParams.delete("state");
    var redirectTo = u.toString();
    setStatus("跳转微信授权…");
    client.auth.signInWithOAuth({ provider: "wechat", redirectTo: redirectTo }).then(function (r) {
      if (r.error) { setStatus("登录失败", "err"); return showMsg(errText(r.error), "err"); }
      location.href = r.data.url;
    });
  }

  function afterLogin() {
    setStatus("登录成功，正在同步…", "ok");
    showMsg("登录成功", "ok");
    resolveAccount();
    refreshLoginUI();
    syncNow().then(function (r) {
      if (r && r.ok) {
        showMsg("同步完成" + (r.pushed ? "，上传 " + r.pushed + " 条" : "") + (r.applied ? "，下载 " + r.applied + " 条" : ""), "ok");
      }
    });
  }

  function signOut() {
    if (!client) return;
    client.auth.signOut().then(function () {
      state.account = "";
      saveState();
      refreshLoginUI();
      showMsg("已退出登录，本机数据仍保留", "ok");
    });
  }

  /* ---------------- 启动 ---------------- */
  function boot() {
    if (booted) return;
    booted = true;

    injectUI();
    installHooks();

    if (!window.WorkBuddyCloud || typeof window.WorkBuddyCloud.createWorkBuddyCloud !== "function") {
      setStatus("云同步不可用（SDK 未加载）", "err");
      return;
    }
    try {
      client = window.WorkBuddyCloud.createWorkBuddyCloud({
        endpoint: CFG.endpoint,
        oauthRelayBaseUrl: CFG.oauthRelayBaseUrl,
        publishableKey: CFG.publishableKey
      });
    } catch (e) {
      setStatus("云同步不可用：" + errText(e), "err");
      return;
    }

    // 微信授权回调（带 code 返回本页时）
    var qs = new URLSearchParams(location.search);
    if (qs.get("code") && (qs.get("provider") === "wechat" || qs.get("state"))) {
      client.auth.handleWechatWebCallback().then(function (r) {
        var clean = new URL(location.href);
        clean.searchParams.delete("code");
        clean.searchParams.delete("state");
        history.replaceState(null, "", clean.toString());
        if (r && r.error) { setStatus("登录失败", "err"); showMsg(errText(r.error), "err"); }
        else if (r && r.data) { afterLogin(); }
      });
    } else {
      refreshLoginUI();
      // 已有会话则自动同步一次
      client.auth.getSession().then(function (sess) {
        if (sess && sess.data) syncNow();
      });
    }

    // 回到前台时拉一次（1 分钟内已同步过则跳过，避免频繁请求）
    document.addEventListener("visibilitychange", function () {
      if (document.hidden) return;
      refreshLoginUI();
      if (Date.now() - (state.lastSyncAt || 0) > 15000) syncNow();
    });
    window.addEventListener("focus", function () { refreshLoginUI(); });

    // 定时同步（每 60 秒，把手机/电脑的改动尽快同步过来）
    setInterval(function () { if (document.hidden) return; syncNow(); }, 60000);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot);
  } else {
    boot();
  }

  // 暴露给调试 / 自动化测试
  window.LinkZCloud = {
    sync: syncNow,
    state: function () { return state; },
    boot: boot
  };
})();
