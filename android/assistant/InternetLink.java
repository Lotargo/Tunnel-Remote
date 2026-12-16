package dev.tunnelremote.assistant;

import java.io.*;
import java.net.*;
import java.nio.ByteBuffer;
import java.security.*;
import java.util.Base64;
import java.util.Locale;
import java.util.concurrent.*;
import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;
import javax.net.ssl.*;
import org.json.JSONObject;
import static java.nio.charset.StandardCharsets.UTF_8;

// Only a pasted TRP1 invitation can open a connection. TLS ends in the PC's
// OpenTunnel SDK. Verify both the system trust chain and the invitation key pin.
final class InternetLink implements Closeable {
    interface Event { void send(String name, String data) throws Exception; }
    private final CompletableFuture<String> answer = new CompletableFuture<>();
    private final CompletableFuture<Boolean> direct = new CompletableFuture<>();
    private final ArrayBlockingQueue<byte[]> outbound = new ArrayBlockingQueue<>(24);
    private final Socket raw = new Socket();
    private volatile boolean relay, closed;
    private static final Base64.Encoder url = Base64.getUrlEncoder().withoutPadding();

    void answer(String sdp) {
        if (sdp != null && sdp.length() < 60000 && !sdp.contains("\n") && !sdp.contains("\r")) answer.complete(sdp);
    }

    void route(boolean open) { direct.complete(open); }

    boolean write(String data) {
        if (!relay || closed || data == null || data.length() > 16384) return false;
        try { return outbound.offer(Base64.getDecoder().decode(data)); }
        catch (IllegalArgumentException ex) { return false; }
    }

    private static String line(InputStream in) throws IOException {
        ByteArrayOutputStream data = new ByteArrayOutputStream();
        while (data.size() < 65536) {
            int b = in.read();
            if (b < 0) throw new EOFException();
            if (b == 10) return data.toString("UTF-8");
            data.write(b);
        }
        throw new IOException("Oversized message");
    }

    private static void send(OutputStream out, String text) throws IOException {
        out.write((text + "\n").getBytes(UTF_8));
        out.flush();
    }

    private static String mac(byte[] key, String input) throws Exception {
        Mac h = Mac.getInstance("HmacSHA256");
        h.init(new SecretKeySpec(key, "HmacSHA256"));
        StringBuilder hex = new StringBuilder();
        for (byte b : h.doFinal(input.getBytes(UTF_8))) hex.append(String.format(Locale.ROOT, "%02x", b));
        return hex.toString();
    }

    void exchange(String invite, boolean emulator, Event event) throws Exception {
        String[] parts = invite.split("\\|", -1);
        if (parts.length != 5 || !parts[0].equals("TRP1") || !parts[1].matches("[0-9a-z]{6,9}") ||
            !parts[2].matches("phone\\.[a-z0-9][a-z0-9-]{0,61}[a-z0-9]\\.opentunnel\\.xyz") ||
            !parts[3].matches("[a-zA-Z0-9_-]{43}") || !parts[4].matches("[a-zA-Z0-9_-]{43}")) throw new IOException();
        long remaining = Long.parseLong(parts[1], 36) * 1000L - System.currentTimeMillis();
        byte[] key = Base64.getUrlDecoder().decode(parts[4]);
        if (remaining <= 0 || remaining > 360000 || !url.encodeToString(key).equals(parts[4])) throw new IOException();
        String host = parts[2];
        raw.connect(new InetSocketAddress(host, 443), 12000);
        SSLSocketFactory factory = (SSLSocketFactory)SSLSocketFactory.getDefault();
        try (SSLSocket socket = (SSLSocket)factory.createSocket(raw, host, 443, true)) {
            socket.setSoTimeout(20000);
            SSLParameters params = socket.getSSLParameters();
            params.setEndpointIdentificationAlgorithm("HTTPS");
            socket.setSSLParameters(params);
            socket.startHandshake();
            byte[] publicKey = socket.getSession().getPeerCertificates()[0].getPublicKey().getEncoded();
            String pin = url.encodeToString(MessageDigest.getInstance("SHA-256").digest(publicKey));
            if (!pin.equals(parts[3])) throw new IOException("Pin mismatch");
            InputStream in = new BufferedInputStream(socket.getInputStream());
            OutputStream out = socket.getOutputStream();
            String challenge = line(in);
            if (!challenge.matches("[a-f0-9]{64}")) throw new IOException();
            String context = invite.substring(0, invite.lastIndexOf('|')) + "|" + challenge;
            send(out, mac(key, "android|" + context));
            String binding = mac(key, "windows|" + context);
            if (!MessageDigest.isEqual(binding.getBytes(UTF_8), line(in).getBytes(UTF_8))) throw new IOException();
            String offer = line(in);
            if (!"offer".equals(new JSONObject(offer).getString("type"))) throw new IOException();
            event.send("internetOffer", new JSONObject().put("offer",offer).put("binding",binding)
                .put("emulator",emulator).toString());
            String sdp = answer.get(10, TimeUnit.SECONDS);
            send(out, sdp);
            boolean open = direct.get(13, TimeUnit.SECONDS);
            send(out, open ? "DIRECT" : "RELAY");
            String choice = line(in);
            if (!choice.equals("DIRECT") && !choice.equals("RELAY")) throw new IOException();
            relay = !open || choice.equals("RELAY");
            String route = relay ? "relay" : "direct";
            byte[] digest = MessageDigest.getInstance("SHA-256").digest(
                (offer + "\0" + sdp + "/" + binding + "/" + route).getBytes(UTF_8));
            long number = Integer.toUnsignedLong(ByteBuffer.wrap(digest).getInt()) % 1000000;
            event.send(route, String.format(Locale.ROOT, "%06d", number));
            if (!relay) return;
            socket.setSoTimeout(0);
            Thread writer = new Thread(() -> {
                try {
                    while (!closed) {
                        out.write(outbound.take());
                        out.flush();
                    }
                } catch (IOException | InterruptedException e) { close(); }
            }, "phone-write");
            writer.start();
            try {
                byte[] buf = new byte[12000];
                while (!closed) {
                    int n = in.read(buf);
                    if (n < 0) throw new EOFException();
                    event.send("relayBytes", android.util.Base64.encodeToString(buf, 0, n, android.util.Base64.NO_WRAP));
                }
            } finally { writer.interrupt(); }
        }
    }

    public void close() {
        closed = true;
        answer.cancel(false);
        direct.cancel(false);
        try { raw.close(); } catch (IOException ignored) {}
    }
}
