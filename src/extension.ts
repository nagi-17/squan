import * as vscode from 'vscode';
import * as path from 'path';

interface NoteAnchor {
  id: string;
  title: string;
  codeUri: string;
  noteFileUri: string;
  startLine: number;
  endLine: number;
}

const STORAGE_KEY = 'squan.noteAnchors';

interface FileGroupNode {
  kind: 'file';
  codeUri: string;
  notes: NoteAnchor[];
}

type NotesTreeItem = FileGroupNode | NoteAnchor;

function isFileGroup(item: NotesTreeItem): item is FileGroupNode {
  return 'kind' in item && item.kind === 'file';
}

class NotesTreeProvider implements vscode.TreeDataProvider<NotesTreeItem> {
  private _onDidChangeTreeData = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this._onDidChangeTreeData.event;

  constructor(private getNotes: () => NoteAnchor[]) {}

  refresh() {
    this._onDidChangeTreeData.fire();
  }

  getTreeItem(element: NotesTreeItem): vscode.TreeItem {
    if (isFileGroup(element)) {
      const uri = vscode.Uri.parse(element.codeUri);
      const fileName = path.basename(uri.fsPath);
      const isInWorkspace = Boolean(vscode.workspace.getWorkspaceFolder(uri));
      const relDir = isInWorkspace
        ? path.dirname(vscode.workspace.asRelativePath(uri, false))
        : '';

      const item = new vscode.TreeItem(
        fileName,
        vscode.TreeItemCollapsibleState.Collapsed
      );
      item.id = `file:${element.codeUri}`;
      item.resourceUri = uri;
      item.iconPath = vscode.ThemeIcon.File;
      item.description =
        relDir && relDir !== '.'
          ? `${relDir} · ${element.notes.length}`
          : `${element.notes.length}`;
      item.tooltip = `${vscode.workspace.asRelativePath(uri, false)} (${element.notes.length} ${
        element.notes.length === 1 ? 'note' : 'notes'
      })`;
      item.contextValue = 'noteFile';
      return item;
    }

    const item = new vscode.TreeItem(
      element.title,
      vscode.TreeItemCollapsibleState.None
    );
    item.id = `note:${element.id}`;
    item.tooltip = element.title;
    item.iconPath = new vscode.ThemeIcon('note');
    item.contextValue = 'noteItem';
    item.command = {
      command: 'squan.openNote',
      title: 'Open Note',
      arguments: [element, true]
    };
    return item;
  }

  getChildren(element?: NotesTreeItem): NotesTreeItem[] {
    if (element) {
      if (isFileGroup(element)) {
        // Order notes from top to bottom as they appear in the source file
        return [...element.notes].sort((a, b) => a.startLine - b.startLine);
      }
      return [];
    }

    const grouped = new Map<string, NoteAnchor[]>();
    for (const note of this.getNotes()) {
      const list = grouped.get(note.codeUri) ?? [];
      list.push(note);
      grouped.set(note.codeUri, list);
    }

    return Array.from(grouped.entries())
      .map(([codeUri, notes]): FileGroupNode => ({
        kind: 'file',
        codeUri,
        notes
      }))
      .sort((a, b) => {
        const pathA = vscode.workspace.asRelativePath(vscode.Uri.parse(a.codeUri), false);
        const pathB = vscode.workspace.asRelativePath(vscode.Uri.parse(b.codeUri), false);
        return pathA.localeCompare(pathB);
      });
  }
}

class NotesCodeLensProvider implements vscode.CodeLensProvider {
  private _onDidChangeCodeLenses = new vscode.EventEmitter<void>();
  readonly onDidChangeCodeLenses = this._onDidChangeCodeLenses.event;

  constructor(private getNotes: () => NoteAnchor[]) {}

  refresh() {
    this._onDidChangeCodeLenses.fire();
  }

  provideCodeLenses(document: vscode.TextDocument): vscode.CodeLens[] {
    const docUri = document.uri.toString();
    return this.getNotes()
      .filter((n) => n.codeUri === docUri)
      .map((note) => {
        const range = new vscode.Range(note.startLine, 0, note.startLine, 0);
        return new vscode.CodeLens(range, {
          title: `$(note) ${note.title}`,
          tooltip: 'Open note file beside code',
          command: 'squan.openNote',
          arguments: [note, false]
        });
      });
  }
}

function getNotesDirectory(context: vscode.ExtensionContext): vscode.Uri {
  const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
  if (workspaceFolder) {
    return vscode.Uri.joinPath(workspaceFolder.uri, '.squan');
  }
  return vscode.Uri.joinPath(context.globalStorageUri, 'notes');
}

function extractTitle(markdown: string, fallback: string): string {
  const firstLine = markdown
    .split('\n')
    .map((line) => line.replace(/^#+\s*/, '').trim())
    .find((line) => line.length > 0 && !line.startsWith('>'));
  return firstLine || fallback;
}

function slugify(text: string): string {
  const slug = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return slug || 'note';
}

async function createUniqueNoteUri(
  notesDir: vscode.Uri,
  sourceFileName: string,
  title: string
): Promise<vscode.Uri> {
  const safeSource = sourceFileName.replace(/[^a-zA-Z0-9._-]/g, '_');
  const slug = slugify(title);
  let candidate = vscode.Uri.joinPath(notesDir, `${safeSource}-${slug}.md`);
  let counter = 2;
  let exists = true;

  while (exists) {
    try {
      await vscode.workspace.fs.stat(candidate);
      candidate = vscode.Uri.joinPath(notesDir, `${safeSource}-${slug}-${counter}.md`);
      counter++;
    } catch {
      exists = false;
    }
  }

  return candidate;
}

function findDeepestSymbol(
  symbols: vscode.DocumentSymbol[],
  line: number
): vscode.DocumentSymbol | undefined {
  for (const sym of symbols) {
    if (line >= sym.range.start.line && line <= sym.range.end.line) {
      return findDeepestSymbol(sym.children, line) ?? sym;
    }
  }
  return undefined;
}

async function suggestNoteTitle(
  document: vscode.TextDocument,
  startLine: number,
  endLine: number
): Promise<{ title: string; symbolName?: string }> {
  // 1. Try language server symbol (e.g., function or class name)
  try {
    const rawSymbols = await vscode.commands.executeCommand<
      (vscode.DocumentSymbol | vscode.SymbolInformation)[]
    >('vscode.executeDocumentSymbolProvider', document.uri);

    if (rawSymbols && rawSymbols.length > 0) {
      if ('children' in rawSymbols[0]) {
        const match = findDeepestSymbol(rawSymbols as vscode.DocumentSymbol[], startLine);
        if (match) {
          return { title: match.name, symbolName: match.name };
        }
      } else {
        const flat = rawSymbols as vscode.SymbolInformation[];
        const match = flat.find(
          (s) =>
            startLine >= s.location.range.start.line &&
            startLine <= s.location.range.end.line
        );
        if (match) {
          return { title: match.name, symbolName: match.name };
        }
      }
    }
  } catch {
    // Symbol provider not available for this file type
  }

  // 2. Fallback: first non-empty line in the selection
  for (let line = startLine; line <= Math.min(endLine, document.lineCount - 1); line++) {
    const text = document.lineAt(line).text.trim();
    if (text.length > 0) {
      const cleaned = text.replace(/[{;]+$/, '').trim();
      const short = cleaned.length > 36 ? `${cleaned.slice(0, 36).trim()}...` : cleaned;
      return { title: short };
    }
  }

  // 3. Final fallback
  return { title: `${path.basename(document.uri.fsPath)} note` };
}

export function activate(context: vscode.ExtensionContext) {
  let notes: NoteAnchor[] = context.workspaceState.get<NoteAnchor[]>(STORAGE_KEY, []);

  // Small gutter icon beside the line number (replaces yellow background highlight)
  const gutterNoteDecoration = vscode.window.createTextEditorDecorationType({
    gutterIconPath: context.asAbsolutePath(path.join('resources', 'note.svg')),
    gutterIconSize: '75%',
    overviewRulerColor: 'rgba(130, 177, 255, 0.7)',
    overviewRulerLane: vscode.OverviewRulerLane.Right
  });

  const treeProvider = new NotesTreeProvider(() => notes);
  const codeLensProvider = new NotesCodeLensProvider(() => notes);

  const updateDecorations = (editor?: vscode.TextEditor) => {
    const targets = editor ? [editor] : vscode.window.visibleTextEditors;
    for (const ed of targets) {
      const docUri = ed.document.uri.toString();
      const decorations: vscode.DecorationOptions[] = notes
        .filter((n) => n.codeUri === docUri)
        .map((n) => {
          const maxLine = Math.max(0, ed.document.lineCount - 1);
          const start = Math.min(Math.max(0, n.startLine), maxLine);
          const args = encodeURIComponent(JSON.stringify([n.id, false]));
          const hover = new vscode.MarkdownString(
            `**$(note) ${n.title}** — [Open Note](command:squan.openNote?${args})`
          );
          hover.isTrusted = true;
          hover.supportThemeIcons = true;
          return {
            range: new vscode.Range(start, 0, start, 0),
            hoverMessage: hover
          };
        });
      ed.setDecorations(gutterNoteDecoration, decorations);
    }
  };

  const persistAndRefresh = () => {
    context.workspaceState.update(STORAGE_KEY, notes);
    treeProvider.refresh();
    codeLensProvider.refresh();
    updateDecorations();
  };

  // Remove anchors whose .md files no longer exist (catches offline & atomic folder deletes)
  const pruneMissingNotes = async () => {
    const kept: NoteAnchor[] = [];
    for (const note of notes) {
      try {
        await vscode.workspace.fs.stat(vscode.Uri.parse(note.noteFileUri));
        kept.push(note);
      } catch {
        // Note file was deleted externally
      }
    }
    if (kept.length !== notes.length) {
      notes = kept;
      persistAndRefresh();
    }
  };

  // Watch from the workspace root so deletes are caught even if .squan/ didn't exist at startup
  const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
  const noteWatcher = workspaceFolder
    ? vscode.workspace.createFileSystemWatcher(
        new vscode.RelativePattern(workspaceFolder, '{.squan,.squan/**}')
      )
    : vscode.workspace.createFileSystemWatcher(
        new vscode.RelativePattern(getNotesDirectory(context), '**')
      );

  const deleteWatcherSub = noteWatcher.onDidDelete((deletedUri) => {
    const deletedPath = deletedUri.fsPath;
    const beforeCount = notes.length;

    notes = notes.filter((n) => {
      const notePath = vscode.Uri.parse(n.noteFileUri).fsPath;
      return notePath !== deletedPath && !notePath.startsWith(deletedPath + path.sep);
    });

    if (notes.length !== beforeCount) {
      persistAndRefresh();
    }
  });

  // Also prune when files/folders are deleted or trashed via VS Code Explorer UI
  const explorerDeleteSub = vscode.workspace.onDidDeleteFiles(() => {
    void pruneMissingNotes();
  });

  // 1. Add Note: right-click code, right-click line number, or press Ctrl+Alt+N
  const addNoteCmd = vscode.commands.registerCommand(
    'squan.addNote',
    async (gutterContext?: { lineNumber?: number; uri?: vscode.Uri }) => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) {
        return;
      }

      const clickedLine =
        typeof gutterContext?.lineNumber === 'number'
          ? Math.max(0, gutterContext.lineNumber - 1)
          : undefined;

      const hasSelection = !editor.selection.isEmpty;
      const clickedInsideSelection =
        clickedLine !== undefined &&
        hasSelection &&
        clickedLine >= editor.selection.start.line &&
        clickedLine <= editor.selection.end.line;

      const startLine =
        clickedLine !== undefined && !clickedInsideSelection
          ? clickedLine
          : editor.selection.start.line;
      const endLine =
        clickedLine !== undefined && !clickedInsideSelection
          ? clickedLine
          : editor.selection.end.line;

      const fileName = path.basename(editor.document.uri.fsPath);
      const suggestion = await suggestNoteTitle(editor.document, startLine, endLine);

      const title = await vscode.window.showInputBox({
        prompt: 'Note title',
        placeHolder: 'e.g., solve() complexity & edge cases',
        value: suggestion.title
      });
      if (!title) {
        return;
      }

      const notesDir = getNotesDirectory(context);
      await vscode.workspace.fs.createDirectory(notesDir);

      const noteFileUri = await createUniqueNoteUri(notesDir, fileName, title);
      const contextMeta = suggestion.symbolName
        ? `> Linked to \`${fileName}\` · \`${suggestion.symbolName}\`\n\n`
        : `> Linked to \`${fileName}\`\n\n`;
      const initialContent = `# ${title}\n\n${contextMeta}`;
      await vscode.workspace.fs.writeFile(
        noteFileUri,
        new TextEncoder().encode(initialContent)
      );

      const newNote: NoteAnchor = {
        id: `note-${Date.now()}`,
        title,
        codeUri: editor.document.uri.toString(),
        noteFileUri: noteFileUri.toString(),
        startLine,
        endLine
      };

      notes.push(newNote);
      persistAndRefresh();

      const noteDoc = await vscode.workspace.openTextDocument(noteFileUri);
      const noteEditor = await vscode.window.showTextDocument(noteDoc, {
        viewColumn: vscode.ViewColumn.Beside,
        preserveFocus: false
      });
      const endPos = noteDoc.positionAt(initialContent.length);
      noteEditor.selection = new vscode.Selection(endPos, endPos);
    }
  );

  // 2. Open Note: accepts a NoteAnchor (sidebar/CodeLens) or note ID (hover link)
  const openNoteCmd = vscode.commands.registerCommand(
    'squan.openNote',
    async (noteOrId: NoteAnchor | string, jumpToCode = true) => {
      const note =
        typeof noteOrId === 'string'
          ? notes.find((n) => n.id === noteOrId)
          : noteOrId;
      if (!note) {
        return;
      }

      if (jumpToCode) {
        const codeDoc = await vscode.workspace.openTextDocument(vscode.Uri.parse(note.codeUri));
        const codeEditor = await vscode.window.showTextDocument(codeDoc, {
          viewColumn: vscode.ViewColumn.One
        });
        const range = new vscode.Range(note.startLine, 0, note.endLine, 0);
        codeEditor.revealRange(range, vscode.TextEditorRevealType.InCenter);
        codeEditor.selection = new vscode.Selection(range.start, range.start);
      }

      const noteUri = vscode.Uri.parse(note.noteFileUri);
      try {
        const noteDoc = await vscode.workspace.openTextDocument(noteUri);
        await vscode.window.showTextDocument(noteDoc, {
          viewColumn: vscode.ViewColumn.Beside
        });
      } catch {
        notes = notes.filter((n) => n.id !== note.id);
        persistAndRefresh();
        vscode.window.showWarningMessage(
          `Note file for "${note.title}" was missing and its anchor has been removed.`
        );
      }
    }
  );

  // 3. Delete Note: removes anchor and deletes the .md file
  const deleteNoteCmd = vscode.commands.registerCommand(
    'squan.deleteNote',
    async (note?: NoteAnchor) => {
      if (!note) {
        return;
      }
      notes = notes.filter((n) => n.id !== note.id);
      try {
        await vscode.workspace.fs.delete(vscode.Uri.parse(note.noteFileUri));
      } catch {
        // File may already have been deleted manually
      }
      persistAndRefresh();
    }
  );

  // 4. Track line shifts live when code is inserted or deleted above/inside anchored sections
  const changeListener = vscode.workspace.onDidChangeTextDocument((event) => {
    const docUri = event.document.uri.toString();
    const docNotes = notes.filter((n) => n.codeUri === docUri);
    if (docNotes.length === 0) {
      return;
    }

    let changed = false;
    for (const change of event.contentChanges) {
      const oldLines = change.range.end.line - change.range.start.line;
      const newLines = change.text.split('\n').length - 1;
      const delta = newLines - oldLines;
      if (delta === 0) {
        continue;
      }

      for (const note of docNotes) {
        const editAboveNote =
          change.range.end.line < note.startLine ||
          (change.range.end.line === note.startLine && change.range.end.character === 0);

        if (editAboveNote) {
          note.startLine = Math.max(0, note.startLine + delta);
          note.endLine = Math.max(note.startLine, note.endLine + delta);
          changed = true;
        } else if (change.range.start.line <= note.endLine) {
          if (change.range.start.line < note.startLine) {
            note.startLine = change.range.start.line;
          }
          note.endLine = Math.max(note.startLine, note.endLine + delta);
          changed = true;
        }
      }
    }

    if (changed) {
      persistAndRefresh();
    }
  });

  // 5. Sync note title whenever you edit and save its .md file
  const saveListener = vscode.workspace.onDidSaveTextDocument((doc) => {
    const savedUri = doc.uri.toString();
    const matchingNote = notes.find((n) => n.noteFileUri === savedUri);
    if (matchingNote) {
      const updatedTitle = extractTitle(doc.getText(), matchingNote.title);
      if (updatedTitle !== matchingNote.title) {
        matchingNote.title = updatedTitle;
        persistAndRefresh();
      }
    }
  });

  const editorChangeListener = vscode.window.onDidChangeActiveTextEditor((editor) => {
    updateDecorations(editor);
  });

  const visibleEditorsListener = vscode.window.onDidChangeVisibleTextEditors(() => {
    updateDecorations();
  });

  context.subscriptions.push(
    vscode.window.registerTreeDataProvider('squanView', treeProvider),
    vscode.languages.registerCodeLensProvider({ scheme: 'file' }, codeLensProvider),
    gutterNoteDecoration,
    noteWatcher,
    deleteWatcherSub,
    explorerDeleteSub,
    addNoteCmd,
    openNoteCmd,
    deleteNoteCmd,
    changeListener,
    saveListener,
    editorChangeListener,
    visibleEditorsListener
  );

  updateDecorations();
  void pruneMissingNotes();
}

export function deactivate() {}