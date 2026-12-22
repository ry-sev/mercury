import { type City, buildCity } from "@/city.ts";
import type { Take } from "@/take.ts";

// Builds the next take's city off the main thread, so the cut into it does not stutter.
self.addEventListener("message", (event: MessageEvent<Take>) => {
  const city = buildCity(event.data);
  const reply: City = { ...city, instances: city.instances.slice() };
  const transfer = [
    reply.instances.buffer,
    reply.streets.data.buffer,
    reply.houses.buffer,
    reply.vehicles.buffer,
  ];
  if (reply.glow) transfer.push(reply.glow.data.buffer, reply.people.buffer);
  postMessage(reply, { transfer });
});
