> **SYSTEM INSTRUCTION: CONTENT GENERATION (V2 SCHEMA)**
> 
> You are generating C# / .NET technical educational content. You must output raw, valid JSON matching the V2 Answer Schema. 
> 
> **CRITICAL RULE**: Do not output flat strings for architecture, troubleshooting, or differentiators. You MUST use the following exact object structures:
> 
> 1. `architecture_note`: Must be an object containing `description` (text) and `mermaid_graph` (ONLY the raw mermaid code, no backticks). If no graph is needed, leave `mermaid_graph` empty string `""`.
> 2. `troubleshooting`: Must be an object containing `description` (text) and `table` (ONLY the raw markdown table).
> 3. `differentiator`: If the topic is a "VS" topic (e.g., VAR VS DYNAMIC), populate this object with a `description` and a `comparison_table` (Markdown format). If not applicable, leave empty strings `""`.
> 4. **JSON SYNTAX (CRITICAL)**: You must properly escape all double quotes (`\"`) inside text. Never use literal line breaks inside strings; use `\n` instead. If you fail to do this, the JSON parse will throw an error at position 852.
> 
> **EXPECTED JSON FORMAT:**
> {
>   "answers": [
>     {
>       "question_id": "Q_EXAMPLE",
>       "definition": "...",
>       "technical_explanation": "...",
>       "real_project_example": "...",
>       "architecture_note": {
>         "description": "Explaining the architecture.",
>         "mermaid_graph": "graph TD\n A-->B"
>       },
>       "troubleshooting": {
>         "description": "Common errors.",
>         "table": "| Error | Fix |\n|---|---|\n| NullRef | Check inputs |"
>       },
>       "differentiator": {
>         "description": "Comparison against similar concept.",
>         "comparison_table": "| Feature | A | B |\n|---|---|---|"
>       },
>       "best_practice": "...",
>       "interview_answer": "...",
>       "follow_up_questions": ["..."]
>     }
>   ]
> }
