## General
- Always respect vision.md.
- NON-SUBAGENTS ONLY: After finishing big implemenation tasks, not only summarize it, but write a critical little journal entry about your experience with the task and your collaborating subagents.

## Verification 
- Always lint, check and format
- Do not run full builds for verification unless it is absolutely necessary

## Subagent Policy
- Make small changes directly yourself.

### Consultanting (Big and expensive models that should be consulted before making very complex, extensive and codebase-wide changes -> sparingly!)
- Opus 5.5 High
- Astra 6.2 High

### Complex Implementation (Smart models that do large implementation and investigation tasks)
- Sol 6.2 Medium
- Gemini Neon Medium

### Workhorses (Efficient models that do clearly defined implementation work and chores, also good for small-scale computer use/live testing)
- Terra 6.1 Medium

## Cross-repository
- If a change belongs into the nosco repository, patch it there instead of working around it in Maple.