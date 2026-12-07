// The client's look: a neutral tool layer that sits on any club's deck. Everything here lives in a
// shadow root, so neither the deck's CSS nor this can reach the other. GLOBAL is the one small
// stylesheet outside it: the speaker chip presenter.js draws in the presenter view and run sheet.
export const STYLES = `
:host{all:initial}
*{box-sizing:border-box}
.root{--fg:#1d1d1f;--muted:#6e6e73;--faint:#8e8e93;--bg:#ffffff;--bg2:#f5f5f7;--bg3:#ececf0;--line:rgb(0 0 0/.09);--line2:rgb(0 0 0/.14);
  --glass:rgb(255 255 255/.86);--accent:#2f6fec;--accent-fg:#fff;--ok:#1f8a4c;--warn:#b25b00;--danger:#c4321f;
  --shadow:0 0 0 1px rgb(0 0 0/.06),0 10px 30px -6px rgb(0 0 0/.22),0 2px 6px rgb(0 0 0/.06);
  --font:ui-sans-serif,-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif;--mono:ui-monospace,SFMono-Regular,Menlo,monospace;
  font:13.5px/1.45 var(--font);color:var(--fg);-webkit-font-smoothing:antialiased;letter-spacing:-.003em}
@media (prefers-color-scheme:dark){.root{--fg:#f2f2f4;--muted:#a1a1a8;--faint:#7c7c84;--bg:#1e1e21;--bg2:#27272b;--bg3:#323237;--line:rgb(255 255 255/.09);--line2:rgb(255 255 255/.15);
  --glass:rgb(30 30 33/.86);--accent:#6c9cff;--accent-fg:#0b1730;--ok:#5fd394;--warn:#f0a35c;--danger:#ff8a78;--shadow:0 0 0 1px rgb(255 255 255/.08),0 12px 34px -6px rgb(0 0 0/.6)}}
button{font:inherit;color:inherit;background:none;border:0;padding:0;cursor:pointer}
button:focus-visible,textarea:focus-visible,input:focus-visible,[tabindex]:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.layer{position:fixed;inset:0;pointer-events:none;z-index:2147483000}
/* Stacking: marks and capture, then the toolbar, then popovers and the drawer, then toasts and dialogs. */
.bar{z-index:2147483001}.pop,.drawer,.menu{z-index:2147483002}.toast,.scrim{z-index:2147483003}
.capture{position:fixed;pointer-events:auto;cursor:crosshair;background:transparent}
.capture.is-text{cursor:text}
/* marks */
.mark{position:fixed;pointer-events:none;border-radius:4px;transition:opacity .15s}
.mark.el{box-shadow:0 0 0 2px var(--c),0 0 0 4px color-mix(in srgb,var(--c) 22%,transparent);background:color-mix(in srgb,var(--c) 7%,transparent)}
.mark.tx{background:color-mix(in srgb,var(--c) 26%,transparent);border-radius:2px;box-shadow:inset 0 -2px 0 var(--c)}
.mark.bx{border:2px dashed var(--c);background:color-mix(in srgb,var(--c) 6%,transparent)}
.mark.orphan{border:2px dashed var(--faint);background:none;box-shadow:none}
.mark.dim{opacity:.35}
.mark.hover{box-shadow:0 0 0 1.5px var(--accent),0 0 0 4px color-mix(in srgb,var(--accent) 18%,transparent);background:color-mix(in srgb,var(--accent) 5%,transparent)}
.tag{position:fixed;pointer-events:none;font:600 11px/1 var(--font);padding:4px 6px;border-radius:5px;background:var(--c,var(--accent));color:#fff;white-space:nowrap;transform:translateY(-100%);margin-top:-4px;max-width:260px;overflow:hidden;text-overflow:ellipsis}
.pin{position:fixed;pointer-events:auto;width:26px;height:26px;margin:-13px 0 0 -13px;border-radius:50% 50% 50% 4px;background:var(--c);color:#fff;display:grid;place-items:center;
  font:700 11.5px/1 var(--font);box-shadow:0 0 0 2px var(--bg),0 4px 12px rgb(0 0 0/.25);transition:transform .12s;cursor:pointer}
.pin:hover,.pin.open{transform:scale(1.12)}
.pin .n{position:absolute;right:-6px;top:-6px;min-width:15px;height:15px;padding:0 3px;border-radius:8px;background:var(--fg);color:var(--bg);font:700 9.5px/15px var(--font);text-align:center}
.pin.agent::after{content:"";position:absolute;left:-3px;bottom:-3px;width:10px;height:10px;border-radius:50%;background:conic-gradient(#8a7bff,#4fd1c5,#ffd166,#8a7bff);box-shadow:0 0 0 2px var(--bg)}
.pin.claimed{animation:pulse 1.6s ease-in-out infinite}.pin.resolved{filter:grayscale(.8);opacity:.7}
@keyframes pulse{50%{box-shadow:0 0 0 2px var(--bg),0 0 0 7px color-mix(in srgb,var(--c) 35%,transparent)}}
@media (prefers-reduced-motion:reduce){.pin.claimed{animation:none}.spin{animation-duration:3s!important}}
/* remote people */
.cursor{position:fixed;pointer-events:none;transition:transform .08s linear;z-index:2}
.cursor svg{display:block;filter:drop-shadow(0 1px 1.5px rgb(0 0 0/.3))}
.cursor span{position:absolute;left:14px;top:16px;font:600 11px/1 var(--font);padding:4px 7px;border-radius:9px 9px 9px 2px;background:var(--c);color:#fff;white-space:nowrap}
/* toolbar */
.bar{position:fixed;left:50%;bottom:18px;transform:translateX(-50%);pointer-events:auto;display:flex;align-items:center;gap:4px;padding:6px;border-radius:14px;
  background:var(--bg);box-shadow:var(--shadow);max-width:calc(100vw - 24px)}
.bar[hidden]{display:none}
.bar .sep{width:1px;height:22px;background:var(--line2);margin:0 4px}
.tb{height:32px;min-width:32px;padding:0 10px;border-radius:9px;display:inline-flex;align-items:center;gap:7px;font-weight:550;white-space:nowrap}
.tb:hover{background:var(--bg3)}.tb.on{background:var(--accent);color:var(--accent-fg)}
.tb .k{font:600 10.5px/1 var(--mono);padding:3px 5px;border-radius:5px;background:var(--bg3);color:var(--muted)}
.tb.on .k{background:rgb(255 255 255/.22);color:inherit}
.count{min-width:18px;height:18px;padding:0 5px;border-radius:9px;background:var(--bg3);font:700 11px/18px var(--font);text-align:center;color:var(--fg)}
.count.hot{background:#ffd166;color:#3a2a00}
.hint{color:var(--muted);font-size:12.5px;padding:0 8px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:320px}
.dot{width:8px;height:8px;border-radius:50%;background:var(--faint);flex:none}.dot.live{background:#22c55e}.dot.connecting{background:#f5b301}.dot.offline,.dot.signed-out{background:var(--danger)}
.faces{display:flex;align-items:center;padding-left:6px}
.face{width:26px;height:26px;border-radius:50%;background:var(--c);color:#fff;display:grid;place-items:center;font:700 11px/1 var(--font);margin-left:-6px;box-shadow:0 0 0 2px var(--glass);position:relative;cursor:pointer}
.face small{position:absolute;right:-4px;bottom:-4px;font:700 9px/1 var(--font);background:var(--fg);color:var(--bg);border-radius:6px;padding:2px 3px}
.face.agent{border-radius:8px}
.agentchip{display:inline-flex;align-items:center;gap:6px;height:26px;padding:0 9px;border-radius:13px;background:var(--bg2);font-size:12px;color:var(--muted);max-width:240px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.spark{width:9px;height:9px;border-radius:50%;background:conic-gradient(#8a7bff,#4fd1c5,#ffd166,#8a7bff);flex:none;animation:spin 2s linear infinite}
@keyframes spin{to{transform:rotate(1turn)}}
/* popovers */
.pop{position:fixed;pointer-events:auto;width:340px;max-width:calc(100vw - 24px);max-height:min(560px,calc(100vh - 24px));display:flex;flex-direction:column;
  background:var(--bg);border-radius:14px;box-shadow:var(--shadow);overflow:hidden;animation:popin .14s ease-out}
@keyframes popin{from{opacity:0;transform:translateY(4px) scale(.98)}}
.pop[hidden]{display:none}
.ph{display:flex;align-items:center;gap:8px;padding:10px 12px 8px;border-bottom:1px solid var(--line)}
.ph .grow{flex:1;min-width:0}
.kinds{display:flex;gap:2px;background:var(--bg2);padding:2px;border-radius:9px}
.kinds button{padding:4px 10px;border-radius:7px;font-weight:600;font-size:12.5px;color:var(--muted)}
.kinds button[aria-pressed="true"]{background:var(--bg);color:var(--fg);box-shadow:0 1px 2px rgb(0 0 0/.12)}
.pb{padding:10px 12px;overflow:auto;display:flex;flex-direction:column;gap:10px}
.pf{display:flex;align-items:center;gap:8px;padding:8px 12px 10px;border-top:1px solid var(--line)}
.pf .grow{flex:1;color:var(--faint);font-size:12px}
.btn{height:30px;padding:0 12px;border-radius:8px;font-weight:600;background:var(--bg2)}
.btn:hover{background:var(--bg3)}.btn.primary{background:var(--accent);color:var(--accent-fg)}.btn.primary:hover{filter:brightness(1.06)}
.btn.ghost{background:none}.btn.ghost:hover{background:var(--bg2)}.btn:disabled{opacity:.5;cursor:default}
.icon{width:28px;height:28px;border-radius:7px;display:grid;place-items:center;color:var(--muted)}.icon:hover{background:var(--bg2);color:var(--fg)}
textarea,input{font:inherit;color:inherit;width:100%;border:1px solid var(--line2);background:var(--bg);border-radius:9px;padding:8px 10px;resize:none;line-height:1.45}
textarea.flat{border-color:transparent;padding:4px 6px;margin:-4px -6px;width:calc(100% + 12px);background:transparent}
textarea.flat:hover{background:var(--bg2)}textarea.flat:focus{background:var(--bg);border-color:var(--line2)}
.quote{border-left:3px solid var(--c,var(--accent));padding:2px 0 2px 9px;color:var(--muted);font-size:12.5px;overflow-wrap:anywhere}
.lbl{font:600 11px/1 var(--font);text-transform:uppercase;letter-spacing:.06em;color:var(--faint);margin-bottom:5px}
.who{display:flex;align-items:center;gap:7px;font-size:12.5px;color:var(--muted)}.who b{color:var(--fg);font-weight:600}
.av{width:22px;height:22px;border-radius:50%;background:var(--c);color:#fff;display:grid;place-items:center;font:700 10px/1 var(--font);flex:none}
.av.agent{border-radius:6px}
.badge{font:700 10px/1 var(--font);padding:3px 6px;border-radius:5px;background:var(--bg3);color:var(--muted);text-transform:uppercase;letter-spacing:.04em}
.badge.task{background:#e8f0ff;color:#2453b3}.badge.suggestion{background:#f2eaff;color:#6b3fc2}.badge.agent{background:linear-gradient(90deg,#ece9ff,#e3fbf7);color:#4a3fb0}
@media (prefers-color-scheme:dark){.badge.task{background:#1d2b4a;color:#9dbbff}.badge.suggestion{background:#2c2142;color:#cdb5ff}.badge.agent{background:#26244a;color:#c4bcff}}
.status{display:flex;align-items:center;gap:8px;padding:8px 10px;border-radius:9px;background:var(--bg2);font-size:12.5px;color:var(--muted)}
.status.ok{color:var(--ok)}
.reply{display:flex;flex-direction:column;gap:3px;padding-top:8px;border-top:1px solid var(--line)}
.typing{font-size:12px;color:var(--muted);font-style:italic}
.diff{display:grid;gap:6px}.diff del{color:var(--danger);text-decoration-thickness:1.5px;background:color-mix(in srgb,var(--danger) 8%,transparent);padding:1px 3px;border-radius:4px}
.ins{border:1px solid color-mix(in srgb,var(--ok) 45%,transparent);background:color-mix(in srgb,var(--ok) 6%,transparent);border-radius:9px}
/* drawer */
.drawer{position:fixed;top:12px;right:12px;bottom:12px;width:360px;max-width:calc(100vw - 24px);pointer-events:auto;display:flex;flex-direction:column;background:var(--bg);border-radius:16px;box-shadow:var(--shadow);overflow:hidden;animation:slidein .18s ease-out}
@keyframes slidein{from{opacity:0;transform:translateX(12px)}}
.drawer[hidden]{display:none}
.dh{padding:14px 14px 10px;border-bottom:1px solid var(--line);display:grid;gap:10px}
.dh h2{margin:0;font:650 15px/1.2 var(--font)}
.chips{display:flex;flex-wrap:wrap;gap:5px}
.chip{height:26px;padding:0 10px;border-radius:13px;background:var(--bg2);font-weight:600;font-size:12px;color:var(--muted);display:inline-flex;align-items:center;gap:6px}
.chip[aria-pressed="true"]{background:var(--fg);color:var(--bg)}
.list{overflow:auto;flex:1;padding:6px}
.group{font:600 11.5px/1 var(--font);color:var(--faint);padding:12px 8px 6px;display:flex;gap:6px;align-items:center}
.item{display:grid;grid-template-columns:22px 1fr;gap:9px;padding:9px 8px;border-radius:10px;cursor:pointer;width:100%;text-align:left}
.item:hover{background:var(--bg2)}
.item .t{overflow:hidden;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical}
.item .m{font-size:11.5px;color:var(--faint);margin-top:3px;display:flex;gap:6px;align-items:center}
.empty{padding:28px 16px;text-align:center;color:var(--muted)}
/* toast + modal */
.toast{position:fixed;left:50%;bottom:76px;transform:translateX(-50%);pointer-events:auto;background:var(--fg);color:var(--bg);padding:9px 14px;border-radius:10px;font-weight:550;box-shadow:var(--shadow);animation:popin .15s ease-out;max-width:calc(100vw - 32px)}
.toast[hidden]{display:none}.toast button{color:inherit;text-decoration:underline;margin-left:8px;font-weight:650}
.scrim{position:fixed;inset:0;pointer-events:auto;background:rgb(0 0 0/.32);display:grid;place-items:center;padding:16px}
.modal{width:min(520px,100%);background:var(--bg);border-radius:16px;box-shadow:var(--shadow);padding:18px 18px 14px;display:grid;gap:12px}
.modal h2{margin:0;font:650 16px/1.3 var(--font)}.modal p{margin:0;color:var(--muted)}
.code{font:12px/1.5 var(--mono);background:var(--bg2);border-radius:9px;padding:9px 10px;overflow-wrap:anywhere;user-select:all;position:relative}
.signin{display:flex;align-items:center;gap:10px}
.menu{position:fixed;pointer-events:auto;min-width:220px;background:var(--bg);border-radius:12px;box-shadow:var(--shadow);padding:6px;display:grid}
.menu button{text-align:left;padding:8px 10px;border-radius:8px}.menu button:hover{background:var(--bg2)}.menu .meta{padding:8px 10px;color:var(--muted);font-size:12px;border-bottom:1px solid var(--line);margin-bottom:4px}
`;

export const GLOBAL = `
.rvw-who{--c:#2f6fec;display:inline-flex;align-items:center;gap:6px;padding:3px 10px 3px 3px;border-radius:999px;background:color-mix(in srgb,var(--c) 13%,#fff);color:color-mix(in srgb,var(--c) 70%,#000);font:500 14px system-ui,sans-serif;white-space:nowrap;vertical-align:middle}
.rvw-who b{display:grid;place-items:center;width:22px;height:22px;border-radius:50%;background:var(--c);color:#fff;font-size:12px}
.rvw-who.is-small{font-size:13px;padding:1px 8px 1px 1px}.rvw-who.is-small b{width:18px;height:18px;font-size:11px}
[data-theme="dark"] .rvw-who{background:color-mix(in srgb,var(--c) 28%,#1e1e21);color:color-mix(in srgb,var(--c) 35%,#fff)}
html.rvw2-annotating .deck .slide, html.rvw2-annotating #stage section{user-select:none!important}
`;
