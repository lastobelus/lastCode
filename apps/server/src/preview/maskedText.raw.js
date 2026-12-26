// oxlint-disable-next-line no-unused-vars -- Chrome evaluates this function in the page.
function readFieldValues(includeUnmasked) {
  const values = [];
  const visit = (root) => {
    for (const element of root.querySelectorAll("*")) {
      if (element.shadowRoot) visit(element.shadowRoot);
      const field = element.localName === "input" || element.localName === "textarea";
      const select = includeUnmasked && element.localName === "select";
      if (!field && !select && !element.isContentEditable) continue;
      if (!includeUnmasked) {
        const dots = getComputedStyle(element).getPropertyValue("-webkit-text-security");
        if (element.type !== "password" && (dots === "none" || dots === "")) continue;
      }
      // Raw as page text shows it, and normalized as the tree does.
      const entries = field
        ? [element.value, element.defaultValue]
        : select
          ? Array.from(element.selectedOptions, (option) => option.value)
          : [element.textContent ?? ""];
      for (const value of entries)
        values.push(
          value,
          value
            .replace(/[\u200b\u00ad]/g, "")
            .trim()
            .replace(/\s+/g, " "),
        );
    }
  };
  visit(document);
  return [...new Set(values.filter((value) => value.trim()))];
}
