import { Server } from "node:http";

const listen = Server.prototype.listen;
Server.prototype.listen = function (...args) {
  this.once("listening", () => {
    if (this.address()?.port === Number(process.env.CHAT_HTTP_PORT)) process.send?.("fairy-listening");
  });
  return listen.apply(this, args);
};
