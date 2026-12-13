// Positions in the post-keystroke document are zero-based UTF-16 line/character pairs.
/** @typedef {{line: number, character: number}} Position */
/** @typedef {{range: {start: Position, end: Position}, newText: string}} Edit */
/** @typedef {{tabSize: number, insertSpaces: boolean, eol: string}} TypingOptions */
/** @typedef {(lines: string[] | ((row: number) => string), at: Position, key: string, options: TypingOptions) => Edit[]} TypingHandler */

function edit(line, start, end, newText) {
    return { range: { start: { line, character: start }, end: { line, character: end } }, newText };
}

// Reading backwards bounds the probe even when the caret is deep in a large file.
function inCode(lineAt, row, eol, maxContextUnits) {
    const preceding = [];
    let units = 0;
    for (let i = row - 1; i >= 0; i--) {
        const line = lineAt(i);
        units += line.length + eol.length;
        if (units > maxContextUnits) return false;
        preceding.push(line);
    }
    const prefix = preceding.length ? preceding.reverse().join(eol) + eol : "";
    const opaque = /\/\*[\s\S]*?(\*\/|$)|<\?\?[\s\S]*?(\?\?>|$)|<\?[\s\S]*?(\?>|$)|`(?:\\[\s\S]|[^`\\])*(`|$)|"(?:\\.|[^"\\\n])*"|\x27(?:\\.|[^\x27\\\n])*\x27|(?<![\w$.\)\]])<[A-Za-z][\w.-]*(?=[\s/>])/g;
    for (const match of prefix.matchAll(opaque)) {
        if (match.slice(1).includes("") || /^<[A-Za-z]/.test(match[0])) return false;
    }
    return true;
}

/** @param {typeof import("./tsp-editing.json")} rules
 *  @param {string} [language]
 *  @returns {TypingHandler} */
export function createTypingHandler(rules, language = "tsp") {
    const { pipeBreak: pipe, brokenList: list } = rules;
    const source = new RegExp(pipe.source);
    const stage = new RegExp(pipe.stage);
    const plain = new RegExp(pipe.plainStage);
    const item = new RegExp(list.item);
    const opener = new RegExp(list.open);
    const control = new RegExp(list.control);

    const closer = new RegExp(rules.templateClose.closer);
    const openTag = new RegExp(rules.templateClose.openTag);
    const openBlock = new RegExp(rules.templateClose.openBlock);
    const closeBlock = new RegExp(rules.templateClose.closeBlock);

    function alignTemplateCloser(lineAt, at) {
        const line = lineAt(at.line);
        if (at.character !== line.length || !closer.test(line)) return [];
        const indent = line.match(/^[ \t]*/)[0];
        const isBlock = closeBlock.test(line);
        let depth = 0;
        let units = 0;
        for (let row = at.line - 1; row >= 0; row--) {
            const previous = lineAt(row);
            units += previous.length + 1;
            if (units > rules.maxContextUnits) break;
            if (isBlock && closeBlock.test(previous)) {
                depth++;
                continue;
            }
            if (!openTag.test(previous) && !(isBlock && openBlock.test(previous))) continue;
            if (depth > 0) { depth--; continue; }
            const target = previous.match(/^[ \t]*/)[0];
            return indent.startsWith(target) && indent !== target ? [edit(at.line, 0, indent.length, target)] : [];
        }
        return [];
    }

    function breakPipe(lineAt, at, options) {
        const line = lineAt(at.line);
        if (line.length !== at.character || !line.endsWith(pipe.operator)) return [];
        const indent = line.match(/^\s*/)[0];
        const parts = line.trimStart().split(pipe.operator).map(p => p.trim());
        const stages = parts.slice(1, -1);
        if (!source.test(parts[0]) || !stages.every(s => stage.test(s))) return [];
        const processing = stages.some(s => !plain.test(s));
        const columns = Array.from(line).reduce((col, ch) => col + (ch === "\t" ? options.tabSize - col % options.tabSize : 1), 0);
        if (columns <= pipe.maxColumns && !(processing && parts.length - 1 >= pipe.processingStages)) return [];
        if (!inCode(lineAt, at.line, options.eol, rules.maxContextUnits)) return [];
        const continuation = indent + (options.insertSpaces ? " ".repeat(options.tabSize) : "\t");
        // Replace only the horizontal space so the caret stays after the typed operator.
        return Array.from(line.matchAll(/[ \t]*\|>/g), m =>
            edit(at.line, m.index, m.index + m[0].length - pipe.operator.length, options.eol + continuation));
    }

    function trailingComma(lineAt, at, options) {
        if (at.line < 2 || lineAt(at.line).trim()) return [];
        const previous = lineAt(at.line - 1);
        if (!item.test(previous) || !/^\s/.test(previous)) return [];
        let n = at.line - 2;
        while (n >= 0 && at.line - n <= list.maxLookbackLines && lineAt(n).trimEnd().endsWith(",")) n--;
        if (n < 0 || at.line - n > list.maxLookbackLines) return [];
        const head = lineAt(n);
        if (!opener.test(head) || control.test(head) || !inCode(lineAt, at.line - 1, options.eol, rules.maxContextUnits)) return [];
        const end = previous.trimEnd().length;
        return [edit(at.line - 1, end, end, ",")];
    }

    return (lines, at, key, options) => {
        const lineAt = typeof lines === "function" ? lines : row => lines[row];
        if (key === ">" && closer.test(lineAt(at.line))) return alignTemplateCloser(lineAt, at);
        if (language !== "tsp") return [];
        if (key === "\n") return trailingComma(lineAt, at, options);
        if (key === ">") return breakPipe(lineAt, at, options);
        return [];
    };
}

// Used by an editor that implements Enter and pairing itself. Native editor
// adapters can instead use createTypingHandler after their native action.
export function createKeyHandler(rules, language = "tsp", options = {}) {
    const settings = { tabSize: rules.indentWidth, insertSpaces: true, eol: "\n", ...options };
    const unit = settings.insertSpaces ? " ".repeat(settings.tabSize) : "\t";
    const config = rules.languages[language].config;
    const enter = rules.languages[language].enter.flatMap(group => rules.enter[group]).map(rule => ({
        before: new RegExp(rule.beforeText),
        after: rule.afterText && new RegExp(rule.afterText),
        previous: rule.previousLineText && new RegExp(rule.previousLineText),
        action: rule.action,
    }));
    const increase = new RegExp(rules.indentationRules.increaseIndentPattern);
    const decrease = new RegExp(rules.indentationRules.decreaseIndentPattern);
    const pairs = [...config.autoClosingPairs].sort((a, b) => b.open.length - a.open.length);
    const autoCloseBefore = config.autoCloseBefore ?? ";:.,=}])>\t \n";
    const localEdits = createTypingHandler(rules, language);
    const outdent = base => base.replace(/\t$| +$/, match =>
        match === "\t" ? "" : match.slice(0, -((match.length - 1) % settings.tabSize + 1)));

    return (lines, at, key, autoPairs = []) => {
        let text = lines.join(settings.eol);
        const start = lines.slice(0, at.line).reduce((offset, line) => offset + line.length + settings.eol.length, 0);
        const current = lines[at.line];
        const before = current.slice(0, at.character);
        const after = current.slice(at.character);
        let cursor = start + at.character;
        let tracked = autoPairs.map(pair => ({ ...pair }));
        function replace(from, to, inserted) {
            text = text.slice(0, from) + inserted + text.slice(to);
            const delta = inserted.length - (to - from);
            tracked = tracked.filter(pair => to <= pair.start || from >= pair.end + pair.close.length ||
                (from >= pair.start + pair.open.length && to <= pair.end));
            for (const pair of tracked) {
                if (to <= pair.start) pair.start += delta;
                if (to <= pair.end) pair.end += delta;
            }
            if (cursor >= to) cursor += delta;
            else if (cursor > from) cursor = from + inserted.length;
        }
        let base = before.match(/^[ \t]*/)[0];
        if (key === "\n") {
            const rule = enter.find(r => r.before.test(before) && (!r.after || r.after.test(after)) &&
                (!r.previous || (at.line > 0 && r.previous.test(lines[at.line - 1]))));
            const action = rule?.action ?? { indent: increase.test(before) ? "indent" : "none" };
            if (action.removeText) base = base.slice(0, Math.max(0, base.length - action.removeText));
            let inner = action.indent === "outdent" ? outdent(base) : base;
            if (action.indent === "indent") inner += unit;
            inner += action.appendText ?? (action.indent === "indentOutdent" ? unit : "");
            const tail = action.indent === "indentOutdent" ? settings.eol + base : "";
            replace(cursor, cursor, settings.eol + inner + tail);
            cursor -= tail.length;
        } else if (key === "Backspace") {
            const pair = tracked.find(p => p.end === cursor && p.start + p.open.length === cursor);
            if (pair) replace(pair.start, cursor + pair.close.length, "");
            else if (cursor) {
                const width = !at.character ? settings.eol.length :
                    /[\uD800-\uDBFF][\uDC00-\uDFFF]$/.test(before) ? 2 : 1;
                replace(cursor - width, cursor, "");
            }
        } else {
            const over = tracked.find(p => p.end + p.consumed === cursor && p.close.startsWith(key, p.consumed));
            if (over) {
                cursor += key.length;
                over.consumed += key.length;
                if (over.consumed === over.close.length) tracked = tracked.filter(p => p !== over);
            } else {
                const input = before + key;
                const pair = pairs.find(p => input.endsWith(p.open));
                const blocked = pair?.notIn?.length && (cursor > rules.maxContextUnits ||
                    pair.notIn.includes(pairContext(text.slice(0, cursor))));
                if (pair && !blocked && (!after || autoCloseBefore.includes(after[0]))) {
                    replace(cursor, cursor, key + pair.close);
                    cursor -= pair.close.length;
                    tracked.push({ start: cursor - pair.open.length, end: cursor, open: pair.open, close: pair.close, consumed: 0 });
                } else {
                    replace(cursor, cursor, key);
                    if (!decrease.test(current) && decrease.test(input + after))
                        replace(start, start + base.length, outdent(base));
                }
            }
        }

        const position = () => {
            const prefix = text.slice(0, cursor).split(settings.eol);
            return { line: prefix.length - 1, character: prefix.at(-1).length };
        };
        if (key === ">" || key === "\n") {
            const snapshot = text.split(settings.eol);
            const edits = localEdits(snapshot, position(), key, settings);
            for (const { range, newText } of edits.reverse()) {
                const offset = snapshot.slice(0, range.start.line).reduce((n, line) => n + line.length + settings.eol.length, 0);
                replace(offset + range.start.character, offset + range.end.character, newText);
            }
        }
        return { text, caret: position(), autoPairs: tracked };
    };
}

function pairContext(prefix) {
    const tokens = /\/\*[\s\S]*?(\*\/|$)|"(?:\\.|[^"\\\n])*("|$)|'(?:\\.|[^'\\\n])*('|$)|`(?:\\[\s\S]|[^`\\])*(`|$)/g;
    for (const token of prefix.matchAll(tokens)) {
        if (token[1] === "") return "comment";
        if (token.slice(2).includes("")) return "string";
    }
    return "code";
}
