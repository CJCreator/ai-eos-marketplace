// AI-EOS live view: the hooks module Claude Code runs beside the command hooks in hooks.json.
// Shows, inside Claude Code, which agent is doing what and how far the workflow has come.
// Read-only: it never hooks tool.call and never decides a permission.
import type { Register } from 'claude-code'

export const register: Register = (on) => {
  on('session.start', async ($, e, next) => {
    $.ui.status(undefined)
    return next(e)
  })
}
