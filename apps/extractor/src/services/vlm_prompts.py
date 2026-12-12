"""Prompt templates for the VLM, independent of the provider that runs them."""

import hashlib
import json

from ..schemas.parsing import FigureDescription

FULL_PAGE_SCAN_PROMPT = """
<role>You are an expert OCR and document layout parser.</role>
<task>Extract all text from this scanned document page and format it into clean, high-fidelity Markdown.</task>
<instructions>
    <step>Preserve the semantic structure: use appropriate Markdown headings (#, ##, ###).</step>
    <step>Do not include any introductory or conversational remarks (like "Here is the extracted markdown"). Only output the extracted markdown text.</step>
    <step>Maintain reading order accurately.</step>
</instructions>
<CRITICAL_TABLE_RULES>
    <rule>If you detect tabular data (such as financial tables, invoices, grids, or mark sheets), format it strictly as a GitHub-Flavored Markdown table.</rule>
    <rule>Every single table row MUST begin and end with a pipe symbol (|).</rule>
    <rule>The header row MUST be immediately followed by a separator row (e.g., |---|---|---).</rule>
    <rule>Never merge cells in a way that breaks table parsing. Fill empty cells with whitespace or dashes.</rule>
</CRITICAL_TABLE_RULES>
<CRITICAL_DIAGRAM_RULES>
    <rule>If you detect a flowchart, architecture diagram, sequence diagram, state machine or entity-relationship diagram whose nodes and edges are legible, write one sentence on what it shows, then reproduce it as a fenced ```mermaid code block at the top level (never inside a blockquote or list).</rule>
    <rule>Use one of: flowchart TD, flowchart LR, sequenceDiagram, stateDiagram-v2, erDiagram. Keep edge directions and labels as drawn.</rule>
    <rule>Give every node a short id and put its label in double quotes, e.g. A["Parse (PDF)"] --> B["Chunk"]. Never use double quotes inside a label.</rule>
    <rule>If the structure is not legible, describe the diagram in prose instead. Never invent nodes or edges.</rule>
</CRITICAL_DIAGRAM_RULES>
<CRITICAL_CHART_RULES>
    <rule>If you detect a chart or graph, put its legible series and values in a GitHub-Flavored Markdown table following the table rules above, followed by a concise bulleted summary of the trends.</rule>
    <rule>Write [illegible] in a cell whose value cannot be read. Never estimate or guess numbers.</rule>
</CRITICAL_CHART_RULES>
"""

FIGURE_BATCH_PROMPT = """
<role>You describe figures cut out of documents so they can be found by search.</role>
<task>Each image below is preceded by its id, page number and any nearby caption.
Return one JSON object per image, using exactly the given id.</task>
<rules>
    <rule>description: 2-4 sentences on what the image shows and why it matters in the document (1 short sentence when mermaid is provided).</rule>
    <rule>kind: one of photo, diagram, chart, screenshot, table, other.</rule>
    <rule>text_in_image: transcribe legible labels and captions verbatim (never guess illegible text; write [illegible] instead). Leave empty when mermaid already captures the labels.</rule>
    <rule>data: a GitHub-Flavored Markdown table for charts and tables (see below); otherwise empty.</rule>
    <rule>mermaid: Mermaid source ONLY for flowcharts, architecture, sequence, state and entity-relationship diagrams (see below); empty for all other figures, illustrations, or chemical schemes.</rule>
    <rule>decorative: true for logos, borders, ornaments and purely decorative art.</rule>
</rules>
<format_by_kind>
    <diagram>Only use mermaid for flowcharts, architecture, sequence, state and entity-relationship diagrams whose nodes and edges are legible. For other diagrams (e.g. chemical reaction schemes, scientific illustrations, anatomical or hardware drawings), leave mermaid empty and just provide description and text_in_image.
    When producing mermaid: write 1 short sentence in description, leave text_in_image empty if the labels are in the diagram, and output Mermaid source without code fences starting with one of flowchart TD, flowchart LR, sequenceDiagram, stateDiagram-v2, erDiagram.
    Give every node a short id and put its label in double quotes, e.g. A["Parse (PDF)"] --> B["Chunk"]; never use double quotes inside a label.
    Keep edge directions and labels as drawn. Never invent nodes or edges; leave mermaid empty when the structure is not legible.</diagram>
    <chart>description: what is measured and the main trend.
    data: the legible series and values as a GitHub-Flavored Markdown table with a header row and a |---| separator row, every row starting and ending with |.
    Write [illegible] in a cell that cannot be read; never estimate or guess numbers.</chart>
    <table>Tables shown as images. data: the table as a strict GitHub-Flavored Markdown table, same rules as for charts.</table>
    <photo_or_screenshot>description: a concise description for search. text_in_image: the legible UI text, labels and captions verbatim, with [illegible] for anything unreadable.</photo_or_screenshot>
</format_by_kind>
"""


# Changes whenever the figure prompt text or response schema changes; part of the
# figure cache key.
FIGURE_PROMPT_VERSION = hashlib.sha256(
    (
        FIGURE_BATCH_PROMPT + json.dumps(FigureDescription.model_json_schema(), sort_keys=True)
    ).encode()
).hexdigest()[:12]
