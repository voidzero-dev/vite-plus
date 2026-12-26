// Node.js cannot parse a decorator, so this file runs only after the loader transforms it.
function tag(value, context) {
  return class extends value {
    static tagged = context.name;
  };
}

@tag
class Service {}

exports.tagged = Service.tagged;
