// Positions in the post-keystroke document are zero-based UTF-16 line/character pairs.
/** @typedef {{line: number, character: number}} Position */
/** @typedef {{range: {start: Position, end: Position}, newText: string}} Edit */
/** @typedef {{tabSize: number, insertSpaces: boolean, eol: string}} TypingOptions */
/** @typedef {(lines: string[] | ((row: number) => string), at: Position, key: string, options: TypingOptions) => Edit[]} TypingHandler */

// Unicode 17 EastAsianWidth.txt, merged W and F ranges.
/*!
UNICODE LICENSE V3

COPYRIGHT AND PERMISSION NOTICE

Copyright © 1991-2026 Unicode, Inc.

NOTICE TO USER: Carefully read the following legal agreement. BY
DOWNLOADING, INSTALLING, COPYING OR OTHERWISE USING DATA FILES, AND/OR
SOFTWARE, YOU UNEQUIVOCALLY ACCEPT, AND AGREE TO BE BOUND BY, ALL OF THE
TERMS AND CONDITIONS OF THIS AGREEMENT. IF YOU DO NOT AGREE, DO NOT
DOWNLOAD, INSTALL, COPY, DISTRIBUTE OR USE THE DATA FILES OR SOFTWARE.

Permission is hereby granted, free of charge, to any person obtaining a
copy of data files and any associated documentation (the "Data Files") or
software and any associated documentation (the "Software") to deal in the
Data Files or Software without restriction, including without limitation
the rights to use, copy, modify, merge, publish, distribute, and/or sell
copies of the Data Files or Software, and to permit persons to whom the
Data Files or Software are furnished to do so, provided that either (a)
this copyright and permission notice appear with all copies of the Data
Files or Software, or (b) this copyright and permission notice appear in
associated Documentation.

THE DATA FILES AND SOFTWARE ARE PROVIDED "AS IS", WITHOUT WARRANTY OF ANY
KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT OF
THIRD PARTY RIGHTS.

IN NO EVENT SHALL THE COPYRIGHT HOLDER OR HOLDERS INCLUDED IN THIS NOTICE
BE LIABLE FOR ANY CLAIM, OR ANY SPECIAL INDIRECT OR CONSEQUENTIAL DAMAGES,
OR ANY DAMAGES WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS,
WHETHER IN AN ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION,
ARISING OUT OF OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THE DATA
FILES OR SOFTWARE.

Except as contained in this notice, the name of a copyright holder shall
not be used in advertising or otherwise to promote the sale, use or other
dealings in these Data Files or Software without prior written
authorization of the copyright holder.
 */
const wide = new RegExp(String.raw`[
\u1100-\u115F \u231A-\u231B \u2329-\u232A \u23E9-\u23EC \u23F0 \u23F3 \u25FD-\u25FE \u2614-\u2615
\u2630-\u2637 \u2648-\u2653 \u267F \u268A-\u268F \u2693 \u26A1 \u26AA-\u26AB \u26BD-\u26BE \u26C4-\u26C5
\u26CE \u26D4 \u26EA \u26F2-\u26F3 \u26F5 \u26FA \u26FD \u2705 \u270A-\u270B \u2728 \u274C \u274E
\u2753-\u2755 \u2757 \u2795-\u2797 \u27B0 \u27BF \u2B1B-\u2B1C \u2B50 \u2B55 \u2E80-\u2E99 \u2E9B-\u2EF3
\u2F00-\u2FD5 \u2FF0-\u303E \u3041-\u3096 \u3099-\u30FF \u3105-\u312F \u3131-\u318E \u3190-\u31E5
\u31EF-\u321E \u3220-\u3247 \u3250-\uA48C \uA490-\uA4C6 \uA960-\uA97C \uAC00-\uD7A3 \uF900-\uFAFF
\uFE10-\uFE19 \uFE30-\uFE52 \uFE54-\uFE66 \uFE68-\uFE6B \uFF01-\uFF60 \uFFE0-\uFFE6 \u{16FE0}-\u{16FE4}
\u{16FF0}-\u{16FF6} \u{17000}-\u{18CD5} \u{18CFF}-\u{18D1E} \u{18D80}-\u{18DF2} \u{1AFF0}-\u{1AFF3}
\u{1AFF5}-\u{1AFFB} \u{1AFFD}-\u{1AFFE} \u{1B000}-\u{1B122} \u{1B132} \u{1B150}-\u{1B152} \u{1B155}
\u{1B164}-\u{1B167} \u{1B170}-\u{1B2FB} \u{1D300}-\u{1D356} \u{1D360}-\u{1D376} \u{1F004} \u{1F0CF}
\u{1F18E} \u{1F191}-\u{1F19A} \u{1F200}-\u{1F202} \u{1F210}-\u{1F23B} \u{1F240}-\u{1F248}
\u{1F250}-\u{1F251} \u{1F260}-\u{1F265} \u{1F300}-\u{1F320} \u{1F32D}-\u{1F335} \u{1F337}-\u{1F37C}
\u{1F37E}-\u{1F393} \u{1F3A0}-\u{1F3CA} \u{1F3CF}-\u{1F3D3} \u{1F3E0}-\u{1F3F0} \u{1F3F4}
\u{1F3F8}-\u{1F43E} \u{1F440} \u{1F442}-\u{1F4FC} \u{1F4FF}-\u{1F53D} \u{1F54B}-\u{1F54E}
\u{1F550}-\u{1F567} \u{1F57A} \u{1F595}-\u{1F596} \u{1F5A4} \u{1F5FB}-\u{1F64F} \u{1F680}-\u{1F6C5}
\u{1F6CC} \u{1F6D0}-\u{1F6D2} \u{1F6D5}-\u{1F6D8} \u{1F6DC}-\u{1F6DF} \u{1F6EB}-\u{1F6EC}
\u{1F6F4}-\u{1F6FC} \u{1F7E0}-\u{1F7EB} \u{1F7F0} \u{1F90C}-\u{1F93A} \u{1F93C}-\u{1F945}
\u{1F947}-\u{1F9FF} \u{1FA70}-\u{1FA7C} \u{1FA80}-\u{1FA8A} \u{1FA8E}-\u{1FAC6} \u{1FAC8}
\u{1FACD}-\u{1FADC} \u{1FADF}-\u{1FAEA} \u{1FAEF}-\u{1FAF8} \u{20000}-\u{2FFFD} \u{30000}-\u{3FFFD}
]`.replace(/\s/g, ""), "u");
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

function displayColumns(line, tabSize) {
    if (/^[ -~]*$/.test(line)) return line.length;
    let columns = 0;
    for (const { segment } of graphemes.segment(line)) {
        if (segment === "\t") columns += tabSize - columns % tabSize;
        else if (/^[\p{Mark}\p{Default_Ignorable_Code_Point}]+$/u.test(segment)) continue;
        else if (wide.test(segment) || /\p{Emoji_Presentation}|\p{Emoji}\uFE0F|\u20E3/u.test(segment)) columns += 2;
        else columns++;
    }
    return columns;
}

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
        const columns = displayColumns(line, options.tabSize);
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
            // Leading padding belongs to the automatic closer; a typed space belongs to its contents.
            const over = key !== " " && tracked.find(p => p.end + p.consumed === cursor && p.close.startsWith(key, p.consumed));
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
