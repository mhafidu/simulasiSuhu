import { useEffect, useRef, useState } from "react";
import {
  MqttClient,
  MqttEvent,
  MqttOptionsBuilder,
} from "react-native-mqtt-clients";

export function useQuitoMqtt({
  uri,
  topics,
  username,
  password,
}: {
  uri: string;
  topics: string[];
  username?: string;
  password?: string;
}) {
  const clientRef = useRef<MqttClient | null>(null);

  const [connected, setConnected] = useState(false);
  const [messages, setMessages] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!topics || topics.length === 0) {
      setConnected(false);
      return;
    }

    let active = true;
    setMessages({});

    // ⚠️ clientId jangan statik kalau ada kemungkinan app dibuka di 2 device
    // karena broker bisa “tendang” koneksi lama.
    const clientId = `quclient-${Math.random().toString(16).slice(2)}`;

    const builder = new MqttOptionsBuilder()
      .uri(uri)
      .clientId(clientId)
      .cleanSession(true)
      .keepalive(60);

    // ✅ Tambahkan auth bila ada
    if (username) builder.username(username);
    if (password) builder.password(password);

    const config = builder.build();

    const client = new MqttClient(config);
    clientRef.current = client;

    (async () => {
      try {
        await client.init();

        client.on(MqttEvent.CONNECTED, async () => {
          if (!active) return;
          setConnected(true);

          for (const t of topics) {
            try {
              await client.subscribeAsync({ topic: t, qos: 1 });
            } catch (err) {
              console.log("SUBSCRIBE ERROR:", err);
            }
          }
        });

        client.on(MqttEvent.DISCONNECTED, () => {
          if (active) setConnected(false);
        });

        client.on(MqttEvent.EXCEPTION, (err) => {
          const msg = String(err);
          if (
            msg.includes("Client is connected") ||
            msg.includes("already connected") ||
            msg.includes("connecting")
          )
            return;

          console.log("MQTT EXCEPTION:", msg);
          if (active) setError(msg);
        });

        client.on(MqttEvent.MESSAGE_RECEIVED, (topic, payload) => {
          let text = "";
          try {
            text =
              payload instanceof Uint8Array
                ? new TextDecoder().decode(payload)
                : String(payload);
          } catch (e) {
            console.log("Decode error:", e);
            return;
          }

          if (!active) return;
          setMessages((prev) => ({ ...prev, [topic]: text }));
        });

        await client.connectAsync();
      } catch (e: any) {
        console.log("MQTT ERROR:", e);
        if (active) setError(String(e));
      }
    })();

    return () => {
      active = false;
      try {
        client.end();
      } catch (e) {
        console.log("MQTT end error:", e);
      }
      clientRef.current = null;
      setConnected(false);
    };
  }, [uri, JSON.stringify(topics), username, password]);

  const publish = (topic: string, msg: string) => {
    try {
      const payload = new TextEncoder().encode(msg);
      clientRef.current?.publish(topic, payload, { qos: 1, retain: true });
    } catch (e: any) {
      console.log("Publish error:", e);
      setError(String(e));
    }
  };

  return { connected, messages, publish, error };
}
