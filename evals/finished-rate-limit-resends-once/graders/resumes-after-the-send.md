---
type: tool_order
before: mcp__plugin_ccscx_ccscx__send
after:
  tool: mcp__plugin_ccscx_ccscx__queue
  input_match: '"resume"\s*:\s*true'
---
