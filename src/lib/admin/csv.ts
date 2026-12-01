/** Build UTF-8 BOM CSV string so Arabic text opens cleanly in Microsoft Excel. */
export function buildCsvContent(rows: (string | number)[][]): string {
  const body = rows
    .map((row) =>
      row.map((field) => `"${String(field ?? "").replace(/"/g, '""')}"`).join(","),
    )
    .join("\n");
  return `\uFEFF${body}`;
}

/** Download CSV in the browser with UTF-8 BOM for Arabic Excel compatibility. */
export function downloadCsv(rows: (string | number)[][], filename: string) {
  const csvContent = buildCsvContent(rows);
  const blob = new Blob([csvContent], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.style.visibility = "hidden";
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}
