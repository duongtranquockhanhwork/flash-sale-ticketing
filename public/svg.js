const NAMESPACE = 'http://www.w3.org/2000/svg';

/** svg('circle', { r: 4 }) and so on; children may be nodes or text. */
export function svg(tag, attributes = {}, ...children) {
  const node = document.createElementNS(NAMESPACE, tag);
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
  node.append(...children);
  return node;
}

/** The same for HTML, with properties instead of attributes. */
export function html(tag, properties = {}, ...children) {
  const node = Object.assign(document.createElement(tag), properties);
  node.append(...children);
  return node;
}
