// The renderer's only door to the main process: window.audial (typed in src/shared/ipc.ts).
import { contextBridge, ipcRenderer, webUtils } from "electron";
import { CH, type AudialApi } from "../shared/ipc";
import { UPDATE_CH, type UpdatesApi } from "../shared/updates";

const invoke = (ch: string, ...a: unknown[]) => ipcRenderer.invoke(ch, ...a);
const listen = (ch: string) => (fn: (...a: any[]) => void) => {
  const h = (_e: unknown, ...a: any[]) => fn(...a);
  ipcRenderer.on(ch, h);
  return () => { ipcRenderer.removeListener(ch, h); };
};

const api: AudialApi = {
  getSettings: () => invoke(CH.getSettings),
  saveSettings: (s) => invoke(CH.saveSettings, s),
  detectAgents: () => invoke(CH.detectAgents),
  installAgent: (a) => invoke(CH.installAgent, a),
  signInAgent: (a) => invoke(CH.signInAgent, a),
  stopTerminal: () => invoke(CH.stopTerminal),
  onTerminalData: listen(CH.terminalData),
  terminalReplay: () => invoke(CH.terminalReplay),
  onTerminalExit: listen(CH.terminalExit),
  onPaste: listen(CH.terminalPaste),
  terminalInput: (d) => ipcRenderer.send(CH.terminalInput, d),
  terminalResize: (c, r) => ipcRenderer.send(CH.terminalResize, c, r),
  onLiveState: listen(CH.liveState),
  liveState: () => invoke(CH.liveState),
  alignCandidates: () => invoke(CH.alignCandidates),
  findLive: () => invoke(CH.liveFind),
  installSurface: () => invoke(CH.liveInstallSurface),
  reveal: (id) => invoke(CH.liveReveal, id),
  liveStop: () => invoke(CH.liveStop),
  setOpenWithLive: (on) => invoke(CH.setOpenWithLive, on),
  audialStatus: () => invoke(CH.audialStatus),
  audialSignIn: () => invoke(CH.audialSignIn),
  audialPending: () => invoke(CH.getAudialPending),
  onAudialPending: listen(CH.audialPending),
  onAudialStatus: listen(CH.audialChanged),
  audialSignOut: () => invoke(CH.audialSignOut),
  audialWarmUp: () => invoke(CH.audialWarmUp),
  onTurns: listen(CH.turns),
  undoTurn: (id) => invoke(CH.undoTurn, id),
  listUndo: () => invoke(CH.undoList),
  undoAction: (id, force) => invoke(CH.undoAction, id, force === true),
  undoKept: () => invoke(CH.undoKept),
  undoPurgeKept: (items) => invoke(CH.undoPurgeKept, items),
  onUndoChanged: listen(CH.undoChanged),
  onNotices: listen(CH.notices),
  notices: () => invoke(CH.getNotices),
  turns: () => invoke(CH.getTurns),
  dismissNotice: (id) => invoke(CH.dismissNotice, id),
  startSession: () => invoke(CH.startSession),
  switchAgent: (a) => invoke(CH.switchAgent, a),
  restartAgent: () => invoke(CH.restartAgent),
  reconnectTools: () => invoke(CH.reconnectTools),
  newChat: () => invoke(CH.newChat),
  exports: () => invoke(CH.exportsList),
  revealFile: (p) => invoke(CH.revealFile, p),
  openExternal: (u) => invoke(CH.openExternal, u),
  reportProblem: () => invoke(CH.reportProblem),
  pathForFile: (f) => webUtils.getPathForFile(f),
  startupError: () => invoke(CH.startupError),
  startupGate: () => invoke(CH.startupGate),
  retryStart: () => invoke(CH.retryStart),
  continueStart: () => invoke(CH.continueStart),
  relaunch: () => invoke(CH.relaunch),
  quit: () => invoke(CH.quit),
  fileKinds: (p) => invoke(CH.fileKinds, p),
  replyFiles: (p) => invoke(CH.replyFiles, p),
  dragFile: (p) => ipcRenderer.send(CH.dragFile, p),
  pickFiles: () => invoke(CH.pickFiles),
  chatSnapshot: () => invoke(CH.chatSnapshot),
  onChatEvent: listen(CH.chatEvent),
  onChatReset: listen(CH.chatReset),
  chatSend: (t, f) => invoke(CH.chatSend, t, f),
  chatInterrupt: () => invoke(CH.chatInterrupt),
  chatUnqueue: (id) => invoke(CH.chatUnqueue, id),
  chatUnqueueAll: () => invoke(CH.chatUnqueueAll),
  chatAnswer: (id, d) => invoke(CH.chatAnswer, id, d),
  chatModels: () => invoke(CH.chatModels),
  chatSetModel: (id) => invoke(CH.chatSetModel, id),
  chatSetSpeed: (sp) => invoke(CH.chatSetSpeed, sp),
  chatStyle: () => invoke(CH.getChatStyle),
  onChatStyle: listen(CH.chatStyle),
  freedomLabels: { ask: "Ask before every change", free: "Change freely, ask before deleting", never: "Never ask" },
  usage: () => invoke(CH.usageView),
  usageChoose: (c) => invoke(CH.usageChoose, c),
  usageSent: () => invoke(CH.usageSent),
  usageQuickAction: (id) => ipcRenderer.send(CH.usageQuickAction, id),
  usageWindowError: (e) => ipcRenderer.send(CH.usageWindowError, e),
};

contextBridge.exposeInMainWorld("audial", api);

const updates: UpdatesApi = {
  status: () => invoke(UPDATE_CH.status),
  check: () => invoke(UPDATE_CH.check),
  restart: () => invoke(UPDATE_CH.restart),
  later: () => invoke(UPDATE_CH.later),
  onStatus: listen(UPDATE_CH.changed),
};

contextBridge.exposeInMainWorld("audialUpdates", updates);
