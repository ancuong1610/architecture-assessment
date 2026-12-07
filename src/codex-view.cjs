const { askCodexFocus } = require('./codex-focus.cjs');
const { buildHarnessPacket, attachHarnessDraft, chatTargets } = require('./harness-bridge.cjs');
const { listCodexSessions } = require('./codex-sessions.cjs');

async function draftArchitecture(vscode, graph, opts) {
  const { isCurrent, storageDirectory } = opts;
  const [target] = chatTargets(vscode);
  const chat = target ? `${target.name} chat` : 'coding agent chat';
  const question = await vscode.window.showInputBox({ title: `Draft for your ${chat}`,
    prompt: `Review the brief in your ${chat} before sending.`,
    placeHolder: graph.history ? 'What should the coding agent explain on this revision?' : 'What should the coding agent explain on this map?',
    validateInput: value => !value.trim() || value.length > 1_000 ? 'Enter a question of 1 to 1,000 characters.' : undefined });
  if (!question?.trim() || !isCurrent()) return;
  const packet = buildHarnessPacket(graph, question.trim(), opts);
  const attached = target && await attachHarnessDraft(vscode, packet, storageDirectory, { isCurrent, target });
  const notice = attached ? `Draft opened. Check for the brief in your ${chat}.` : `The draft could not be attached to your ${chat}.`;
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

// choice: { engine, executable, run } from selectEngine. Without it the Codex CLI from the settings is used.
// unified: the unified map context ({ model, docStructure, intent, fingerprints }) that grounds the answer when it exists.
async function askArchitecture(vscode, graph, controller, onStart, preview, workspaceRoot, choice, unified) {
  const engine = choice?.engine === 'claude' ? 'claude' : 'codex';
  const name = engine === 'claude' ? 'Claude' : 'Codex';
  const executable = engine === 'claude' ? choice.executable : choice?.executable ?? vscode.workspace.getConfiguration('architectureAssessment').get('codexExecutable');
  let session;
  if (workspaceRoot && engine === 'codex') {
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
    title: session ? `Continue ${session.label}` : preview ? `Ask ${name} about the selected change` : `Ask ${name} about this architecture`,
    prompt: session ? (preview ? 'Submitting adds a read-only turn with the map and up to 6 KiB of the selected committed diff to this saved chat.' :
      'Submitting adds a read-only turn with the question and a bounded architecture snapshot to this saved chat.') :
      preview ? `${name} receives the question, a bounded map, and up to 6 KiB of the selected committed diff.` :
      unified ? `${name} receives the question and a bounded excerpt of the map you see: box names, file paths, flows and relations. No source code.` :
      `${name} receives the question and a bounded architecture snapshot.`,
    placeHolder: preview ? 'What behavior do these changed lines introduce?' :
      graph?.history && !unified ? 'What changed in this revision?' : 'How does catalogue search reach the backend?',
    validateInput: value => !value.trim() || value.length > 1000 ? 'Enter a question of 1 to 1,000 characters.' : undefined
  });
  if (!question?.trim() || controller.signal.aborted) return undefined;
  onStart?.();
  return vscode.window.withProgress({ location: vscode.ProgressLocation.Notification,
    title: `${name} is exploring the architecture`, cancellable: true }, async (_progress, cancellation) => {
    const listener = cancellation.onCancellationRequested(() => controller.abort());
    try {
      if (cancellation.isCancellationRequested) controller.abort();
      if (session) {
        const current = await listCodexSessions(workspaceRoot, { executable, signal: controller.signal });
        if (!current.some(item => item.id === session.sessionId)) {
          throw new Error('The selected Codex chat is no longer available in this workspace. Choose a chat again.');
        }
      }
      return await askCodexFocus(graph, question.trim(), { engine, ...(executable && { executable }), ...(choice?.run && { run: choice.run }),
        signal: controller.signal, preview, sessionId: session?.sessionId, workspaceRoot, ...(unified && { unified }) });
    } catch (error) {
      if (!controller.signal.aborted) throw error;
    } finally {
      listener.dispose();
    }
  });
}

module.exports = { askArchitecture, draftArchitecture, openCodexSidebar };
