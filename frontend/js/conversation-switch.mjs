// Conversation switching as a single transaction.
//
// One switch epoch owns the visible conversation. Every switch, new-chat,
// return-home and clear begins a new epoch and aborts the previous epoch's
// AbortController, so any async callback captured under an older epoch is
// stale and must be dropped instead of appending into (or caching against)
// whatever conversation happens to be active when it finally resolves.

import { dedupeMessages, upsertMessageElement } from "./messages.mjs";

export function createConversationSwitch() {
  let epoch = 0;
  let controller = null;
  return {
    // Begin a new switch transaction. Aborts the previous transaction's
    // in-flight loads and invalidates every callback captured before now.
    begin() {
      epoch += 1;
      controller?.abort();
      controller = new AbortController();
      return { epoch, signal: controller.signal };
    },
    current: () => epoch,
    signal: () => controller?.signal,
    isCurrent: (candidate) => candidate === epoch,
  };
}

// Order messages by the server-assigned seq when present. Legacy messages
// without seq keep their array order; timestamps never reorder history
// (a fabricated or skewed `at` must not reshuffle a restored thread).
export function sortMessagesBySeq(messages) {
  return (Array.isArray(messages) ? messages : [])
    .map((message, index) => ({ message, index }))
    .sort((a, b) => {
      const aSeq = Number.isFinite(a.message?.seq) ? a.message.seq : null;
      const bSeq = Number.isFinite(b.message?.seq) ? b.message.seq : null;
      if (aSeq !== null && bSeq !== null && aSeq !== bSeq) return aSeq - bSeq;
      return a.index - b.index;
    })
    .map(({ message }) => message);
}


// Merge the root thread's messages with the latest work task's messages.
// Overlapping copies (same turn / seq) collapse to one; the result follows
// server seq order, never `at` order.
export function mergeConversationMessages(rootMessages, taskMessages) {
  const all = [...(Array.isArray(rootMessages) ? rootMessages : []), ...(Array.isArray(taskMessages) ? taskMessages : [])]
    .filter((message) => message && typeof message.content === "string");
  return dedupeMessages(sortMessagesBySeq(all));
}

// True loading skeleton: solid blocks only, no translucent overlay of the
// previous conversation and no cached preview content.
export function createConversationSkeleton(doc = document) {
  const skeleton = doc.createElement("div");
  skeleton.className = "conversation-loading";
  skeleton.setAttribute("role", "status");
  skeleton.setAttribute("aria-label", "正在加载对话");
  for (const width of ["skeleton-bar-wide", "skeleton-bar-narrow", "skeleton-bar-wide", "skeleton-bar-mid"]) {
    const bar = doc.createElement("div");
    bar.className = "skeleton-bar " + width;
    bar.setAttribute("aria-hidden", "true");
    skeleton.append(bar);
  }
  return skeleton;
}

const OVERLAY_SELECTORS = [
  "#sheet-backdrop", "#context-sheet", "#tools-sheet", "#item-sheet",
  "#repo-sheet", "#settings-sheet", "#topbar-menu", "#model-menu",
  "#home-model-menu", "#approval-mode-menu", "#home-approval-mode-menu",
  "#home-repo-menu", "#app-toast",
];

// Synchronously unmount everything belonging to the previous conversation:
// messages, progress, attachments, composer input, overlays and dialogs.
// The conversation area is replaced in one operation with either the
// skeleton (loading a target) or the supplied empty-state node.
export function unmountConversationView({ doc = document, conversation, placeholder = null, inputs = [], attachmentBoxes = [] } = {}) {
  for (const selector of OVERLAY_SELECTORS) {
    const el = doc.querySelector(selector);
    if (el) el.hidden = true;
  }
  for (const dialog of doc.querySelectorAll("dialog[open]")) dialog.close?.();
  for (const box of attachmentBoxes) {
    if (!box) continue;
    box.replaceChildren();
    box.hidden = true;
  }
  for (const input of inputs) {
    if (!input) continue;
    input.value = "";
    input.style.height = "auto";
  }
  if (conversation) {
    if (placeholder) conversation.replaceChildren(placeholder);
    else conversation.replaceChildren();
    conversation.scrollTop = 0;
  }
}

// Collect restored messages into a DocumentFragment and commit them with a
// single replaceChildren, so no frame ever shows a half-restored thread.
// Late appends after commit (e.g. a diff fetch resolving) go straight to the
// container, but only while the owning epoch is still current.
export function createFragmentRenderer({ container, buildMessage, isCurrent = () => true } = {}) {
  const fragment = document.createDocumentFragment();
  let committed = false;
  const addNode = (node, key = null) => {
    if (!node) return node;
    if (!committed) {
      if (key?.turnId) upsertMessageElement(fragment, node, key);
      else fragment.append(node);
    } else if (isCurrent()) {
      if (key?.turnId) upsertMessageElement(container, node, key);
      else container.append(node);
    }
    return node;
  };
  return {
    addMessage(role, text, meta = {}) {
      return addNode(buildMessage(role, text, meta), { role, turnId: meta.turnId || "" });
    },
    addNode,
    commit() {
      committed = true;
      container.replaceChildren(fragment);
      container.scrollTop = container.scrollHeight;
    },
  };
}

// Thread binding bar (branch / PR chips) rendered from switch-owned state.
export function createThreadBindingBar({ element, getState }) {
  return function syncThreadBindingBar() {
    const bar = element();
    if (!bar) return;
    const { boundBranch, boundPr, currentTask } = getState();
    const br = boundBranch || currentTask?.branch || currentTask?.inheritBranch || "";
    const pr = boundPr || currentTask?.pr || currentTask?.inheritPr || null;
    if (!br && !pr?.number) { bar.hidden = true; bar.replaceChildren(); return; }
    const prClosed = pr?.state === "closed" && !pr?.merged;
    const prOpen = Boolean(pr?.number && !prClosed && (pr.state === "open" || pr.merged === false || currentTask?.status === "AWAITING_APPROVAL"));
    const isPrMerged = !prOpen && Boolean(pr?.state === "merged" || pr?.merged || (currentTask?.status === "DELIVERED" && currentTask?.mergeSha) || (!pr?.number && getState().boundBranchState === "merged_main"));
    const stateLabel = isPrMerged ? "已合并" : (pr?.number ? "等待审批" : "进行中");
    if (!br && (!pr?.number || prClosed)) { bar.hidden = true; bar.replaceChildren(); return; }
    bar.hidden = false;
    bar.replaceChildren();
    if (br) {
      const chip = document.createElement("span");
      chip.className = "thread-binding-chip";
      chip.textContent = br;
      bar.append(chip);
    }
    if (pr?.number && !prClosed) {
      const link = document.createElement(pr.url ? "a" : "span");
      link.className = "thread-binding-chip thread-binding-pr" + (isPrMerged ? " merged" : "");
      link.textContent = "PR #" + pr.number + " · " + stateLabel;
      if (pr.url) { link.href = pr.url; link.target = "_blank"; link.rel = "noopener noreferrer"; }
      bar.append(link);
    }
  };
}

// Load one conversation as a switch transaction: begin epoch (aborting the
// previous load), unmount old DOM behind a skeleton, fetch with the epoch
// signal, drop every late result, then commit the restored messages with a
// single fragment replaceChildren. No cached preview is ever rendered and
// rendering never writes the cache; the stored id is written only for a
// confirmed chat thread while its epoch is still current.
export function createConversationLoader(deps) {
  const {
    api, switcher, beginSwitch, buildMessage, conversationEl, setThreadState,
    setConversationLoading, setRepo, syncComposerMode, syncTopbar,
    syncThreadBindingBar, idleProgress, paint, followTask, renderApprovalCard,
    notifiedStates, getSelectedModel, menus, homeView, clearConversation,
    showHomeView, setLastDiffData, cache, stored, actions,
  } = deps;
  const { isChatThread, restoreTaskThread, renderConversationLoadError, syncThreadUrl, showToast } = actions;

  async function load(id, targetRepo, { markRead = false } = {}) {
    const { epoch, signal } = beginSwitch(createConversationSkeleton());
    const isCurrent = () => switcher.isCurrent(epoch);
    setThreadState({ activeChatThreadId: id, rootThreadId: id });
    setConversationLoading(true);
    deps.showChatView();
    setRepo(targetRepo);
    syncComposerMode(); syncTopbar(); syncThreadBindingBar(); syncThreadUrl(targetRepo, id);
    let task, conversationThreadId = id;
    try {
      task = await api.task(id, targetRepo, { signal });
      if (!isCurrent()) return;
      conversationThreadId = task.conversationThreadId || task.taskId;
      const rootThread = conversationThreadId !== task.taskId
        ? await api.task(conversationThreadId, targetRepo, { signal })
        : (task.latestTaskId ? task : null);
      if (!isCurrent()) return;
      if (rootThread) {
        let latest = rootThread;
        if (rootThread.latestTaskId && rootThread.latestTaskId !== rootThread.taskId) {
          try { latest = await api.task(rootThread.latestTaskId, targetRepo, { signal }); } catch { latest = rootThread; }
        }
        if (!isCurrent()) return;
        task = { ...latest, conversationThreadId, messages: mergeConversationMessages(rootThread.messages, latest.messages) };
      }
    } catch (error) {
      if (!isCurrent() || error?.name === "AbortError") return;
      setConversationLoading(false);
      if (error?.status === 404) {
        const cached = cache.read(id, targetRepo);
        if (cached?.msgs?.length) {
          setThreadState({
            activeChatThreadId: id, rootThreadId: id,
            activeChatThread: { taskId: id, repo: targetRepo, status: "CHAT", threadType: "chat", messages: cached.msgs },
          });
          const renderer = createFragmentRenderer({ container: conversationEl(), buildMessage, isCurrent });
          for (const msg of dedupeMessages(cached.msgs)) {
            renderer.addMessage(msg.role, msg.content ?? msg.text ?? "", { ...(msg.meta || {}), modelUsed: msg.modelUsed || msg.meta?.modelUsed, at: msg.at, turnId: msg.turnId, restored: true });
          }
          renderer.commit();
          idleProgress();
          showToast("服务端记录未找到，已恢复本地缓存；本地消息尚未同步。");
          syncThreadUrl(targetRepo, id); syncComposerMode();
          return;
        }
      }
      const renderer = createFragmentRenderer({ container: conversationEl(), buildMessage, isCurrent });
      renderConversationLoadError(error, {
        targetRepo, clearStoredConversationId: stored.clear, reset: () => clearConversation(),
        showHomeView, refreshHome: () => homeView().refresh(), showToast,
        addMessage: renderer.addMessage, appendNode: renderer.addNode,
        conversation: conversationEl(), retry: () => load(id, targetRepo, { markRead }),
      });
      if (isCurrent()) renderer.commit();
      return;
    }
    if (!isCurrent()) return;
    if (markRead && task.unread) {
      task.unread = false;
      homeView().patchTaskCache?.(id, { unread: false });
      await api.updateTask(id, targetRepo, { unread: false }, { signal }).catch(() => {});
      if (!isCurrent()) return;
    }
    setConversationLoading(false);
    if (!cache.sync({ id: conversationThreadId, repo: targetRepo, messages: task.messages || [] })) {
      showToast("本地消息缓存同步失败；服务端记录仍为准。");
    }
    const renderer = createFragmentRenderer({ container: conversationEl(), buildMessage, isCurrent });
    if (isChatThread(task)) {
      setThreadState({
        activeChatThreadId: conversationThreadId, activeChatThread: task,
        rootThreadId: task.rootThreadId || conversationThreadId,
        lastWorkTaskId: task.lastWorkTaskId || task.parentTaskId || null,
        boundBranch: task.boundBranch || task.inheritBranch || "",
        boundPr: task.boundPr || task.inheritPr || null,
        boundBranchState: task.branchState || "none", expanded: false,
      });
      idleProgress(); syncComposerMode(); syncTopbar(); syncThreadBindingBar();
      if (!getSelectedModel().provider && task.modelUsed?.model) menus().renderModelLabel(task.modelUsed);
      restoreTaskThread({ task, notifiedStates, addMessage: renderer.addMessage, api, isCurrent });
      renderer.commit();
      // Explicit history migration: rebuild + freeze each historical
      // turn's work-summary row from the stored event log and mount
      // its host on the matching assistant bubble, instead of letting
      // the next send's SSE replay from after=0 rebuild (and pollute)
      // the live turn. Awaited so the seq watermark is set before any
      // new turn opens its stream; failure leaves messages untouched.
      if (deps.hydrateHistory) {
        try { await deps.hydrateHistory(task, targetRepo, isCurrent); } catch {}
        if (!isCurrent()) return;
      }
      const pendingCard = task.pendingAction?.approvalCard || task.chatTurn?.pendingAction?.approvalCard;
      if (pendingCard?.status === "pending") renderApprovalCard(pendingCard, targetRepo, task.taskId);
      if (isCurrent()) stored.set(targetRepo, conversationThreadId);
      syncThreadUrl(targetRepo, conversationThreadId);
      return;
    }
    setThreadState({ activeChatThreadId: conversationThreadId, activeChatThread: null, expanded: true });
    paint(task, { notify: false });
    const pendingCard = task.pendingAction?.approvalCard || task.chatTurn?.pendingAction?.approvalCard;
    if (pendingCard?.status === "pending") renderApprovalCard(pendingCard, targetRepo, task.taskId);
    restoreTaskThread({
      task, notifiedStates, addMessage: renderer.addMessage, api, isCurrent,
      onDiffReady: (d) => { if (isCurrent()) setLastDiffData(d); },
    });
    renderer.commit();
    syncThreadUrl(targetRepo, conversationThreadId);
    followTask(task, targetRepo);
  }
  return { load };
}
