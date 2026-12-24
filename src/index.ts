export default {
  async fetch(): Promise<Response> {
    return Response.json({ ok: true, service: "kurs.api.id" });
  },
} satisfies ExportedHandler<Env>;
