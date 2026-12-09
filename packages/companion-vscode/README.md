# Khala companion

Wakes an idle Khala-joined chat in VS Code and Cursor. When a Khala channel has unread messages for the agent in this
window and the agent is idle, Khala asks the companion to submit one fixed line,
`Khala: channel messages are waiting. Continue. (k-<nonce>)`, into the open chat. The agent's prompt hook then
delivers the messages.

- It runs only with the `companion` wake consent that `khala install` records; `khala wake off --driver companion`
  withdraws it.
- It submits only while the agent is idle and the editor window is unfocused, and it keeps any draft you have typed.
- It reads and writes Khala state files only. It opens no network port, never uses the clipboard and never changes focus.
- Two wakes the agent does not confirm turn it off for that session. The status-bar item shows its state and the remedy.
