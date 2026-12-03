# Group member activity

Related: #3006.

Click a working or typing member in the group conversation or its Details panel
to inspect that member’s work without leaving the group. A dialog shows the
triggering group message and assignment when recorded, run status and timing,
the current step, recent tool calls, outputs, and errors. The dialog follows the
selected turn, not later work by the same Bot.

The host resolves the room and member to their current group Session. Use the
existing vault-redacted Session event reads, projecting only a bounded set of
events from that turn. Do not display the generated group prompt, raw tool
arguments, or reasoning. Use existing group approval and stop actions; keep the
separate link to the Bot’s own chat explicitly labeled as such.
