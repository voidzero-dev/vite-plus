enum Message {
  text = 'thrown by the script',
}

// Not an `Error`, so there is no stack, which has frames of Node.js.
throw Message.text;
