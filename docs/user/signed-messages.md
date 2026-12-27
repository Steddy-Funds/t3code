# Signed messages

T3 Code can sign messages automatically on your Mac, iPhone, iPad, or Android device. Each device keeps its own private PGP key. Each connected machine decides which keys it trusts.

## Set up a device

1. Open **Settings → Identity** and create a signing key with your GitHub username. You can have one key per GitHub account on each device. Choose a default key or pick a different one for a project. **Use default** clears a project choice.
2. To publish your key, copy the public key, open [GitHub’s GPG key page](https://github.com/settings/gpg/new), and check that you’re signed in to the right account. Paste the key and save it. On Mac, T3 Code copies the public key and opens GitHub when you create it. Check the key in **Identity** to see when it appears on GitHub.
3. Check which machines trust this key. Publishing makes it easier to find the key. You can also pin a first key and sign without publishing it.

If you turn on biometric protection for a mobile key, your device asks you to authenticate each time you sign, including when you send a message.

## Trust a key on your machines

**Starting with an empty machine?** In **Identity**, select the machines where you want to pin your first key. Compare the full fingerprint and confirm. If you use several machines, pin the same first key on each one. On Mac, approve the local pin too. If you cancel Touch ID, choose **Try again** to finish on the Mac without pinning the servers twice.

**Adding a phone to machines that already trust your Mac?** Publish the phone’s public key. On the trusted Mac, open **Settings → Identity → People → Add person**. Look up your GitHub username, match the full fingerprint with the phone, and use the same name as your existing entry. Approve the addition with your trusted Mac key. Both device keys can belong to you.

You can also endorse another person’s key from a trusted device. Sync signed additions and removals to the other machines and check each result. Retry offline machines when they reconnect. Manual pins stay on the machine where you made them. If a machine first trusted the signing key after you endorsed another key, approve the addition again there.

To require a trusted signature, turn on **Signed only** for a machine with a trusted person key. That machine refuses unsigned messages, answers, and approvals. Mail holds replies that do not verify. If your key is missing, pin it on the receiving machine so delivery can resume. Agents continue to work.

In a browser, **Settings → Identity** shows your machines, keys, trusted people, and unsigned messages. Use the Mac or mobile app to sign.

## What gets signed

- **Messages and queued edits** cover the words you send, attachments, target thread, and what you reply to, including in side chats. Dictation signs the final text after your edits. A voice message includes the recording itself, even when you send it without text. If an agent edits a queued message, the signature is removed and the model is told an agent changed it.
- **[Mail replies](./mail.md)** include what you wrote, the questions and choices you answered, any action you picked, comments and attached files. Each row in a bundle gets its own signature. A reply to a policy question goes separately to the policy agent. **Undo** restores your draft and sending again signs a new reply.
- **Comments** on diffs, files, plans, images, previews and quoted responses go with the message you sign. The signature covers the places you marked and any screenshots or marked copies attached to the message.
- **Answers and approvals** cover your response and the exact question, options, or approval details you saw. You can still cancel or decline without feedback when **Signed only** is on.
- **Scheduled prompts** cover the prompt or webhook prompt template and the task ID. Timing, target thread, and incoming webhook data are outside the signature. Editing the prompt without signing again or having an agent update the task clears the signature.
- **Copying and quoting** a signed message carries its proof into another T3 Code composer as a quote. Use **Copy for gpg** to copy a block you can check with `gpg --verify`.

For Mail, open the receiving thread to check the signature or copy the signed reply. T3 Code adds
delivery details for the agent, such as where to find an attachment. Those details are outside the
signature and stay out of the copy. If a thread moved to another machine, the reply arrives as a
signed quote addressed to the original thread.

## Sign an earlier message

On mobile, tap the unsigned mark beside your message, or open **Settings → Identity → Unsigned messages** and select a message. Choose **Load more** for older messages. On Mac, use the message menu or **Identity → Your messages → Unsigned messages**.

Review the words and attached files, then select **Sign this**. The message keeps its original sent time and shows when you signed it. Signing leaves the message in place and doesn’t send it to the agent again.

The machine must trust your signing key. Pending messages, guest messages, scheduled runs, mail replies, and agent-edited text aren’t eligible. If the message or its files changed, refresh and review the message again.

## What the marks mean

- **Signed** means the machine verified the signature with a trusted key.
- **Unsigned** means the message arrived without a signature, for example from a browser or before you set up signing.
- **Unknown key** means the machine doesn’t trust this key. That alone doesn’t mean the message changed.
- **Invalid signature** means the signature doesn’t match the content or the key was removed before the machine checked it.
- **Withdrawn or replaced** means the signer later signed a retraction or replacement. On Mac, use **Notify** to tell active threads that quoted it. Settled threads stay settled.
- **Recovery break** records a manual pin on a machine that already had a key history.

A signature shows that someone with access to the private key signed the content. It can’t tell you who was holding the device, who originally wrote pasted text, or whether an agent followed the instruction. Signing doesn’t encrypt your messages.

## Replace or remove a key

To rotate a key you still have, replace it in **Identity**. The current key signs the addition of its replacement and its own removal. Publish the new public key if you use GitHub, and check for pending updates on each machine. On Mac, select **Finish replacing** if a replacement stopped halfway.

Removing trust on a machine and deleting a private key from a device are separate actions. Messages a machine verified before removal stay valid and show the removal date. Messages first checked afterward show as invalid. Deleting the private key means you can no longer sign with it.

If you lose a device, use another trusted key to remove the lost key and endorse a replacement. If you have no trusted key left, create a key on your new device and pin it manually on each machine. This leaves a permanent **Recovery break** in each machine’s key log.
