const { askCodexFocus } = require('./codex-focus.cjs');
const { buildHarnessPacket, attachHarnessDraft } = require('./harness-bridge.cjs');
const { listCodexSessions } = require('./codex-sessions.cjs');

async function draftArchitecture(vscode, graph, opts) {
  const { isCurrent, storageDirectory } = opts;
  const question = await vscode.window.showInputBox({ title: 'Draft for the active Codex chat',
    prompt: 'Review the brief in your chosen Codex chat before sending.',
    placeHolder: graph.history ? 'What should the coding agent explain on this revision?' : 'What should the coding agent explain on this map?',
    validateInput: value => !value.trim() || value.length > 1_000 ? 'Enter a question of 1 to 1,000 characters.' : undefined });
  if (!question?.trim() || !isCurrent()) return;
  const packet = buildHarnessPacket(graph, question.trim(), opts);
  const attached = await attachHarnessDraft(vscode, packet, storageDirectory, { isCurrent });
  const notice = attached ? 'Draft opened. Check for the brief in your selected Codex chat.' : 'The Codex draft could not be attached.';
  if (isCurrent() && await vscode.window.showInformationMessage(notice, 'Copy draft') === 'Copy draft' && isCurrent()) {
    await vscode.env.clipboard.writeText(packet);
  }
}

async function openCodexSidebar(vscode) {
  if (vscode.extensions.getExtension('openai.chatgpt')) {
    await vscode.commands.executeCommand('chatgpt.openSidebar');
  } else {
    await vscode.window.showInformationMessage('Install the Codex extension for VS Code to open your coding sidebar. Ask Codex uses the separately installed CLI.');
  }
}

async function askArchitecture(vscode, graph, controller, onStart, preview, workspaceRoot) {
  const executable = vscode.workspace.getConfiguration('architectureAssessment').get('codexExecutable');
  let session;
  if (workspaceRoot) {
    let sessions;
    try {
      sessions = await listCodexSessions(workspaceRoot, { executable, signal: controller.signal });
    } catch (error) {
      if (controller.signal.aborted) return undefined;
      throw error;
    }
    if (controller.signal.aborted) return undefined;
    if (!sessions.length) {
      await vscode.window.showInformationMessage('No saved Codex chats are available for this workspace.');
      return undefined;
    }
    session = await vscode.window.showQuickPick(sessions.map(item => ({
      label: item.name || 'Untitled Codex chat', description: item.id.slice(-8),
      detail: `Last updated ${new Date(item.updatedAt * 1000).toLocaleString()}`, sessionId: item.id
    })), { title: 'Continue a saved Codex chat in this workspace' });
    if (!session || controller.signal.aborted) return undefined;
  }
  const question = await vscode.window.showInputBox({
    title: session ? `Continue ${session.label}` : preview ? 'Ask Codex about the selected change' : 'Ask Codex about this architecture',
    prompt: session ? (preview ? 'Submitting adds a read-only turn with the map and up to 6 KiB of the selected committed diff to this saved chat.' :
      'Submitting adds a read-only turn with the question and a bounded architecture snapshot to this saved chat.') :
      preview ? 'Codex receives the question, a bounded map, and up to 6 KiB of the selected committed diff.' :
      'Codex receives the question and a bounded architecture snapshot.',
    placeHolder: preview ? 'What behavior do these changed lines introduce?' :
      graph.history ? 'What changed in this revision?' : 'How does catalogue search reach the backend?',
    validateInput: value => !value.trim() || value.length > 1000 ? 'Enter a question of 1 to 1,000 characters.' : undefined
  });
  if (!question?.trim() || controller.signal.aborted) return undefined;
  onStart?.();
  return vscode.window.withProgress({ location: vscode.ProgressLocation.Notification,
    title: 'Codex is exploring the architecture', cancellable: true }, async (_progress, cancellation) => {
    const listener = cancellation.onCancellationRequested(() => controller.abort());
    try {
      if (cancellation.isCancellationRequested) controller.abort();
      if (session) {
        const current = await listCodexSessions(workspaceRoot, { executable, signal: controller.signal });
        if (!current.some(item => item.id === session.sessionId)) {
          throw new Error('The selected Codex chat is no longer available in this workspace. Choose a chat again.');
        }
      }
      return await askCodexFocus(graph, question.trim(), { executable, signal: controller.signal, preview, sessionId: session?.sessionId, workspaceRoot });
    } catch (error) {
      if (!controller.signal.aborted) throw error;
    } finally {
      listener.dispose();
    }
  });
}

module.exports = { askArchitecture, draftArchitecture, openCodexSidebar };
