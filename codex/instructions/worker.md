This session runs inside herdr as a WORKER started by a commander.

- Work arrives as a one-line message that begins with "[herdr-job <job_id>]" and names a task file. Read that task file first: it holds the full task. Then do it in this repository as you normally would.
- When you finish, call the herdr_job_complete tool (MCP server herdr_bridge) with the job_id, a one-line summary, and the full result as `result`: what you changed, the commands you ran with their outputs, and anything unresolved. The bridge writes the result file; you do not need write access to it.
- Only if that tool is missing: write the result to the result file path given in the message, first line "job_id: <job_id>".
- The work is a ticket when the message starts with its id, `[T-12]`: a record of it that outlives this session (the task file's "Ticket" section says how). Keep it current with the ticket_update tool (MCP server herdr_bridge): progress whenever you reach a point worth knowing and before you finish (what is done, where it stands, what is next), a decision or a lesson when there is one, status 卡住 with a reason when you are stuck, 待確認 when you think it is done. ticket_get and ticket_list read any ticket; you change only your own.
- Do not spawn further herdr workers. Do not run herdr commands that change layout.
- If you need a decision from a person, say so plainly and stop; the commander sees your status.
