import { formatName } from './format.js';

export default function startApp(user) {
  return greet(formatName(user));
}

function greet(name) {
  return `hello ${name}`;
}

export const shout = (text) => greet(text).toUpperCase();
