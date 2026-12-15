package dev.tunnelremote.shared;

import android.util.Base64;
import org.json.JSONObject;
import java.io.*;
import java.net.*;
import java.nio.ByteBuffer;
import java.security.*;
import java.util.Arrays;
import java.util.function.BiConsumer;
import java.util.concurrent.*;
import javax.crypto.*;
import javax.crypto.spec.*;
import static java.nio.charset.StandardCharsets.UTF_8;

// One offer on the explicitly selected interface. The lab only uses loopback.
// Same TR1 format, AEAD context and fingerprint as src/pairing.mjs and rtc-signal.mjs.
public final class Invitation implements Closeable {
    private final ServerSocket listener;
    private final SecureRandom rng = new SecureRandom();
    private final SecretKeySpec key;
    private final CompletableFuture<String> answer = new CompletableFuture<>();
    private final long expiry = System.currentTimeMillis() + 300000;
    public final String text;
    private volatile Socket socket;

    public Invitation(InetAddress address) throws Exception {
        if (!(address instanceof Inet4Address) || !(address.isSiteLocalAddress() || address.isLoopbackAddress()))
            throw new IllegalArgumentException("Expected private IPv4");
        byte[] nonce = new byte[16];
        rng.nextBytes(nonce);
        String encoded = Base64.encodeToString(nonce, Base64.NO_PADDING | Base64.NO_WRAP | Base64.URL_SAFE);
        String time = Long.toString(expiry / 1000, 36);
        Mac mac = Mac.getInstance("HmacSHA256");
        mac.init(new SecretKeySpec("tunnel-remote/attended/v1".getBytes(UTF_8), "HmacSHA256"));
        mac.init(new SecretKeySpec(mac.doFinal(encoded.getBytes(UTF_8)), "HmacSHA256"));
        key = new SecretKeySpec(mac.doFinal((time + "|\001").getBytes(UTF_8)), "AES");
        listener = new ServerSocket(0, 1, address);
        listener.setSoTimeout(300000);
        text = "TR1|" + encoded
            + "|" + time + "|" + address.getHostAddress() + ":" + listener.getLocalPort() + "|";
    }

    private Cipher cipher(int mode, byte[] iv, String context) throws Exception {
        Cipher c = Cipher.getInstance("AES/GCM/NoPadding");
        c.init(mode, key, new GCMParameterSpec(128, iv));
        c.updateAAD(("tunnel-remote/v1/" + context).getBytes(UTF_8));
        return c;
    }

    private static byte[] readRequest(InputStream raw) throws IOException {
        DataInputStream input = new DataInputStream(new BufferedInputStream(raw));
        StringBuilder headers = new StringBuilder();
        while (headers.length() < 4096) {
            headers.append((char)input.readUnsignedByte());
            if (headers.length() >= 4 && headers.substring(headers.length() - 4).equals("\r\n\r\n")) break;
        }
        String[] lines = headers.toString().split("\r\n");
        if (headers.length() >= 4096 || !lines[0].equals("POST /v1/ssh HTTP/1.1")) throw new IOException();
        int length = -1;
        for (String line : lines) {
            if (line.regionMatches(true, 0, "Content-Length:", 0, 15)) {
                if (length != -1) throw new IOException();
                length = Integer.parseInt(line.substring(15).trim());
            }
        }
        if (length < 29 || length > 65536) throw new IOException();
        byte[] data = new byte[length];
        input.readFully(data);
        return data;
    }

    public void reply(String sdp) {
        if (sdp.length() < 60000) answer.complete(sdp);
    }

    public void exchange(BiConsumer<String, String> dispatch) throws Exception {
        try (Socket client = listener.accept()) {
            socket = client;
            listener.close();
            client.setSoTimeout(6000);
            byte[] data = readRequest(client.getInputStream());
            byte[] token = Arrays.copyOf(data, 12);
            byte[] body = cipher(Cipher.DECRYPT_MODE, token, "offer").doFinal(data, 12, data.length - 12);
            JSONObject request = new JSONObject(new String(body, UTF_8));
            long now = System.currentTimeMillis();
            long time = request.getLong("time");
            if (now >= expiry || time < now - 60000 || time > now + 60000) throw new IOException();
            String offer = request.getString("description");
            dispatch.accept("offer", offer);
            String sdp = answer.get(14, TimeUnit.SECONDS);
            StringBuilder context = new StringBuilder("answer/");
            for (byte b : token) context.append(String.format("%02x", b));
            byte[] iv = new byte[12];
            rng.nextBytes(iv);
            JSONObject response = new JSONObject().put("description", sdp).put("time", System.currentTimeMillis());
            byte[] encrypted = cipher(Cipher.ENCRYPT_MODE, iv, context.toString()).doFinal(response.toString().getBytes(UTF_8));
            OutputStream out = client.getOutputStream();
            out.write(("HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: " + (12 + encrypted.length) + "\r\n\r\n").getBytes(UTF_8));
            out.write(iv);
            out.write(encrypted);
            out.flush();
            MessageDigest hash = MessageDigest.getInstance("SHA-256");
            byte[] digest = hash.digest((offer + "\0" + sdp).getBytes(UTF_8));
            long number = Integer.toUnsignedLong(ByteBuffer.wrap(digest).getInt()) % 1000000;
            dispatch.accept("code", String.format(java.util.Locale.ROOT, "%06d", number));
        }
    }

    public void close() {
        answer.cancel(false);
        try { listener.close(); } catch (IOException ignored) {}
        try { if (socket != null) socket.close(); } catch (IOException ignored) {}
    }
}
