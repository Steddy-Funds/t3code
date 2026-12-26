# Signed messages

Sign the messages, answers, approvals, and scheduled prompts you send to agents with a key held on your Mac, and choose which people each machine trusts.

## Set up signing

Open **Settings → Identity** in the Mac app (or run **Identity settings** from the command palette).

1. **Create a key**: Enter your GitHub username and select **Create signing key**. T3 Code creates a signing key protected by your Mac’s Keychain, copies the public key to your clipboard, and opens GitHub's GPG key page so you can add it. When GitHub serves the key, the row shows **On GitHub**. You can also pin the key and sign messages without adding it to GitHub.
2. **Pin your machines**: Select **Pin on N machines**, check the key fingerprint and the machines listed, and confirm. Each machine updates only after its server accepts the pin. Approve the pin on your Mac too. If you cancel Touch ID, choose **Try again** to finish on the Mac without pinning the servers twice. Machines that are offline, need an update, lack permission, or are already pinned to another key stay listed in their own rows so you can retry them later.
3. **Require signed messages (optional)**: Turn on **Signed only** for any machine that has a pinned key. That machine refuses unsigned messages, answers, and approvals, including those sent from a phone or a browser. Mail replies stay unsigned and wait while **Signed only** is on: they are not lost and arrive once you turn **Signed only** off. Agents continue to work.
4. **Trust other people (optional)**: Under **People**, select **Add person**, enter their GitHub username, and pick their key by fingerprint. Your Mac signs the key update and offers to apply it to your other pinned machines.

You can hold one signing key per GitHub account, pick a default under **Sign with**, and set a different key per project.

In a browser, **Settings → Identity** shows your pinned keys, machines, trusted people, and unsigned messages, while key creation and signing stay in the Mac app. In the mobile apps, you can change **Signed only** for each machine in the server’s thread settings.

## What gets signed

- **Messages and queued edits**: Sending or editing a queued message from the Mac app signs the text, attachments, target thread, and what it replies to. If an agent edits a queued message, the signature is removed and the model is told an agent changed it.
- **Answers and approvals**: Answering a question card or responding to an approval request from the Mac app signs your response together with a hash of the exact question, options, or approval details shown on screen. Plain cancel or decline actions without feedback still work even when **Signed only** is on.
- **Scheduled prompts**: Saving a scheduled task from the Mac app signs its prompt text (or prompt template for webhook tasks). The signature covers the prompt words—not the schedule, timing, target thread, or incoming webhook payload data. Editing the prompt without re-signing, or an agent updating the task, clears the signature.
- **Copying and quoting**: Copying a signed message puts a verifiable block on the clipboard so pasting it into another T3 composer attaches a quote chip. Run **Copy for gpg** from the message menu or command palette to copy a standard PGP clearsigned block you can check with `gpg --verify`.

## What the marks mean

- **Signed**: The message matches a key trusted by the machine and its signature verified.
- **Unsigned**: The message was sent without a signature, such as from a phone, a browser, a mail reply, or before signing was set up. In the Mac app, open **Settings → Identity → Your messages → Unsigned messages** to open a thread or sign an individual message after the fact (guest messages, scheduled runs, and agent-edited text are not offered).
- **Unknown key**: This machine doesn’t trust the key. That alone doesn’t mean the message changed.
- **Invalid signature**: The signature doesn’t match the signed content, or the key was removed before this machine checked the message. The message or its attachments may have changed.
- **Withdrawn or replaced**: The signer later signed a retraction or replacement for that message. Use **Notify** to let active threads that quoted it know; settled threads stay settled.
- **Recovery break**: A key was pinned by hand on a machine that already had trusted keys. The break stays in the machine's key log.

## What a signature proves and what it doesn't

For messages, answers, and approvals, a valid signature proves that the holder of the corresponding private key signed those exact words, attachments, and target thread, and that the receiving machine trusted that key. For scheduled prompts, a valid signature proves the prompt words and task ID—not the schedule, timing, target thread, or incoming webhook payload.

A signature does not prove:

- That the person is physically at the Mac (anyone who can unlock that Mac can sign with its key).
- That text pasted or quoted from somewhere else came from the person mentioned in it.
- That an agent followed the instruction.
- Privacy or encryption: signing proves authorship and integrity, not secrecy.

## If you replace or lose a key

To rotate a key you still have on your Mac, select **Replace** on its row. Your current key signs the new one in and is then removed, so your machines—including ones that reconnect later—pick up the new key without pinning by hand. Put the new public key on GitHub the usual way. If a replacement stops halfway, select **Finish replacing** on the same row.

To remove a key without replacing it, select the remove button on the Mac. Messages this machine checked before removal stay valid and show when you removed it; messages first checked after removal show as invalid with the key's person and removal date. Check each machine for pending removals. If another of your keys is still trusted there, it can sign the addition of your next key.

On your new Mac, open **Settings → Identity**, create a new signing key, and select **Pin a new key** (or **Pin again** on each machine). Pinning by hand replaces the trust anchor on each selected machine and records a **Recovery break** in its key log so the reset stays visible.
