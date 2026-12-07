# Group member activity

Related: #3006.

Click a working or typing member in the group conversation or its Details panel
to inspect that member’s work without leaving the group. A dialog shows the
triggering group message and assignment when recorded, run status and timing,
the current step, recent tool names and outcomes, and Bot progress messages. The dialog follows the
selected turn, not later work by the same Bot.

The host resolves the room and member to their current group Session. Use the
existing vault-redacted Session event reads, projecting only a bounded set of
events from that turn. Do not display the generated group prompt, raw tool
arguments, raw tool results or exception text, or reasoning. The dialog receives
an opaque reference, not the hidden Session address; generic reads cannot open
that address. Stop and one-time approval decisions are checked against that
reference on the host. Approvals without a verified turn stay in their existing
surfaces. Keep the separate link to the Bot’s own chat explicitly labeled as such.
