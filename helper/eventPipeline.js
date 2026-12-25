const HEARTBEAT_MS = 15000;

/** Writes Server-Sent Events for the chat stream and keeps idle proxies from closing it. */
class AgentEventPipeline {
  constructor(res) {
    this.res = res;
    this.heartbeat = null;
  }

  get isOpen() {
    return !this.res.destroyed && !this.res.writableEnded;
  }

  emit(type, message, data = {}) {
    if (!this.isOpen) return;
    this.res.write(`data: ${JSON.stringify({ type, message, timestamp: new Date().toISOString(), ...data })}\n\n`);
  }

  startHeartbeat() {
    this.heartbeat = setInterval(() => {
      if (this.isOpen) this.res.write(": heartbeat\n\n");
    }, HEARTBEAT_MS);
  }

  close() {
    clearInterval(this.heartbeat);
    this.heartbeat = null;
    if (this.isOpen) this.res.end();
  }

  status(message) {
    this.emit("status", message);
  }

  toolCall(tool, message, args) {
    this.emit("tool_call", message, { tool, args });
  }

  /** Something the page should do now, e.g. change a filter. */
  action(message, action) {
    this.emit("action", message, { action });
  }

  toolResult(tool, message) {
    this.emit("tool_result", message, { tool });
  }
}

module.exports = AgentEventPipeline;
