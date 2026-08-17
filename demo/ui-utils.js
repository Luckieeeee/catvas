const dateFormatter = new Intl.DateTimeFormat(undefined, {
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
});

export function formatDate(value) {
  return dateFormatter.format(new Date(value));
}

export function replaceOptions(select, options, selectedValue = "") {
  select.replaceChildren(...options.map(({ label, value }) => new Option(label, value)));
  select.value = selectedValue;
}