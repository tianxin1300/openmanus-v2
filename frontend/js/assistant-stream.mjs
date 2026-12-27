export function createAssistantStream({ container, createElement }) {
  let element = null;
  let text = "";
  function begin() {
    finish();
    text = "";
    element = createElement({ role: "assistant", text: "思考中…" });
    element.dataset.streaming = "true";
    container.append(element);
    container.scrollTop = container.scrollHeight;
  }
  function append(delta) {
    if (!element || !delta) return;
    text += String(delta);
    const body = element.querySelector(".msg-body");
    if (body) body.textContent = text;
    container.scrollTop = container.scrollHeight;
  }
  function finish() {
    element?.remove();
    element = null;
    text = "";
  }
  return { begin, append, finish };
}
