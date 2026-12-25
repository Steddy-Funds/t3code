# Signed messages

Sign the messages you send to agents with a key held on your Mac, and choose which people each machine trusts.

## Set up signing

Open **Settings → Identity** in the Mac app (or run **Identity settings** from the command palette).

1. **Create a key**: Enter your GitHub username and select **Create signing key**. T3 Code creates a signing key in your Mac's Secure Enclave, copies the public key to your clipboard, and opens GitHub's GPG key page so you can add it. When GitHub serves the key, the row shows **On GitHub**. You can also pin the key and sign messages without adding it to GitHub.
2. **Pin your machines**: Select **Pin on your machines**, check the key fingerprint and the machines listed, and confirm. Each machine updates only after its server accepts the pin. Machines that are offline, need an update, lack permission, or are already pinned to another key stay listed in their own rows so you can retry them later.
3. **Require signed messages (optional)**: Turn on **Signed only** for any machine that has a pinned key. That machine refuses unsigned messages, including messages sent from a phone or a browser. Agents continue to work.
4. **Trust other people (optional)**: Under **People**, select **Add person**, enter their GitHub username, and pick their key by fingerprint. Your Mac signs the roster update and offers to apply it to your other pinned machines.

You can hold one signing key per GitHub account, pick a default under **Sign with**, and set a different key per project.

On a phone or in a browser, **Settings → Identity** shows your pinned keys, machines, trusted people, and unsigned messages, while key creation and signing stay in the Mac app.

## What the marks mean

- **Signed**: The message matches a key in the machine's trusted roster and its signature verified.
- **Unsigned**: The message was sent without a signature, such as from a phone, a browser, or before signing was set up. In the Mac app, open **Settings → Identity → Your messages → Unsigned messages** to open a thread or sign an individual message after the fact.
- **Unverified or changed**: The signature failed verification, the message or its attachments changed after signing, or the signing key is not in that machine's roster.
- **Withdrawn or replaced**: The signer later signed a retraction or replacement for that message.
- **Recovery break**: A key was pinned by hand on a machine that already had a roster. The break stays in the machine's key log.

## What a signature proves and what it doesn't

A valid signature proves that the private key in the signing Mac's Secure Enclave signed those exact words, attachments, and target thread, and that the receiving machine trusted that key.

A signature does not prove:

- That the person is physically at the Mac (anyone who can unlock that Mac can sign with its key).
- That text pasted or quoted from somewhere else came from the person mentioned in it.
- That an agent followed the instruction.
- Privacy or encryption: signing proves authorship and integrity, not secrecy.

## If you lose a key

Messages already signed by the old key stay signed.

On your new Mac, open **Settings → Identity**, create a new signing key, and select **Pin a new key** (or **Pin again** on each machine). Pinning by hand replaces the trust anchor on each selected machine and records a **Recovery break** in its key log so the reset stays visible.
