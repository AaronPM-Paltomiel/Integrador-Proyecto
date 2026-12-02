package com.dmonster.health;

import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;

import java.io.IOException;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.Executors;

/**
 * Microservicio ligero Java 17 de salud y latencia para D'Monster.
 * Solo realiza lecturas controladas hacia destinos configurados por variables de entorno.
 */
public final class HealthServiceApp {

    private final long startedAtMs = System.currentTimeMillis();
    private final int connectTimeoutMs;
    private final int requestTimeoutMs;
    private final String publishableKey;
    private final List<HealthEvaluator.ServiceTarget> targets;
    private final HttpClient httpClient;

    public HealthServiceApp() {
        this.connectTimeoutMs = parseIntEnv("CONNECT_TIMEOUT_MS", 2500);
        this.requestTimeoutMs = parseIntEnv("REQUEST_TIMEOUT_MS", 3500);
        String key = envOrDefault("SUPABASE_PUBLISHABLE_KEY", "");
        if (key.toLowerCase().startsWith("sb_secret_")) {
            throw new IllegalStateException("Prohibido usar clave sb_secret_ en microservicio de salud");
        }
        this.publishableKey = key;

        this.targets = new ArrayList<>();
        addTarget("frontend", envOrDefault("FRONTEND_URL", "http://dmonster-frontend-test:5500/login.html"), "D'Monster", false);
        addTarget("supabase_rest", envOrDefault("SUPABASE_REST_URL", "http://supabase_kong_dmonster-local:8000/rest/v1/productos?select=id&limit=1"), "\"id\"", true);
        addTarget("supabase_auth", envOrDefault("SUPABASE_AUTH_URL", "http://supabase_auth_dmonster-local:9999/health"), "GoTrue", true);

        this.httpClient = HttpClient.newBuilder()
                .connectTimeout(Duration.ofMillis(connectTimeoutMs))
                .followRedirects(HttpClient.Redirect.NEVER)
                .build();
    }

    private void addTarget(String name, String rawUrl, String keyword, boolean sendApiKey) {
        if (!HealthEvaluator.isAllowedConfiguredUri(rawUrl)) {
            throw new IllegalArgumentException("URL de configuracion invalida para " + name);
        }
        targets.add(new HealthEvaluator.ServiceTarget(name, URI.create(rawUrl.trim()), keyword, sendApiKey));
    }

    public void start(int port) throws IOException {
        HttpServer server = HttpServer.create(new InetSocketAddress("0.0.0.0", port), 0);
        server.setExecutor(Executors.newFixedThreadPool(4));

        server.createContext("/health", exchange -> {
            if (!"GET".equalsIgnoreCase(exchange.getRequestMethod())) {
                sendJson(exchange, 405, "{\"error\":\"Method Not Allowed\"}");
                return;
            }
            String path = exchange.getRequestURI().getPath();
            if ("/health".equals(path) || "/health/".equals(path)) {
                handleSelfHealth(exchange);
            } else if ("/health/services".equals(path)) {
                handleServicesHealth(exchange);
            } else {
                sendJson(exchange, 404, "{\"error\":\"Not Found\"}");
            }
        });

        server.start();
        System.out.println(HealthEvaluator.formatLogJson("INFO", "startup", "exito", 0, "port=" + port + " targets=" + targets.size()));
    }

    private void handleSelfHealth(HttpExchange exchange) throws IOException {
        long t0 = System.nanoTime();
        long uptime = System.currentTimeMillis() - startedAtMs;
        String json = HealthEvaluator.buildSelfHealthJson(uptime);
        long durMs = (System.nanoTime() - t0) / 1_000_000L;
        System.out.println(HealthEvaluator.formatLogJson("INFO", "health_self", "exito", durMs, "status=UP"));
        sendJson(exchange, 200, json);
    }

    private void handleServicesHealth(HttpExchange exchange) throws IOException {
        long totalStart = System.nanoTime();
        List<HealthEvaluator.ServiceCheckResult> checks = new ArrayList<>();

        for (HealthEvaluator.ServiceTarget t : targets) {
            long t0 = System.nanoTime();
            try {
                URI effectiveUri = resolveDockerUnderscoreUri(t.uri());
                HttpRequest.Builder reqBuilder = HttpRequest.newBuilder(effectiveUri)
                        .GET()
                        .timeout(Duration.ofMillis(requestTimeoutMs));
                if (t.sendApiKey() && !publishableKey.isBlank()) {
                    reqBuilder.header("apikey", publishableKey);
                }
                HttpResponse<String> resp = httpClient.send(reqBuilder.build(), HttpResponse.BodyHandlers.ofString(StandardCharsets.UTF_8));
                long latMs = (System.nanoTime() - t0) / 1_000_000L;
                HealthEvaluator.ServiceCheckResult res = HealthEvaluator.evaluateHttpResponse(t.name(), resp.statusCode(), resp.body(), t.expectedKeyword(), latMs);
                checks.add(res);
                if (!res.isUp()) {
                    System.out.println(HealthEvaluator.formatLogJson("WARN", "check_" + t.name(), "down", latMs, res.detail()));
                }
            } catch (Exception ex) {
                long latMs = (System.nanoTime() - t0) / 1_000_000L;
                if (ex instanceof InterruptedException) {
                    Thread.currentThread().interrupt();
                }
                HealthEvaluator.ServiceCheckResult fail = HealthEvaluator.failureResult(t.name(), latMs, ex);
                checks.add(fail);
                System.out.println(HealthEvaluator.formatLogJson("ERROR", "check_" + t.name(), "error_tecnico", latMs, fail.detail()));
            }
        }

        boolean allUp = checks.stream().allMatch(HealthEvaluator.ServiceCheckResult::isUp);
        int status = allUp ? 200 : 503;
        long totalMs = (System.nanoTime() - totalStart) / 1_000_000L;
        System.out.println(HealthEvaluator.formatLogJson(allUp ? "INFO" : "WARN", "health_services", allUp ? "UP" : "DOWN", totalMs, "http=" + status));
        sendJson(exchange, status, HealthEvaluator.buildServicesHealthJson(checks));
    }

    private static URI resolveDockerUnderscoreUri(URI original) throws java.net.UnknownHostException {
        if (original.getHost() != null) {
            return original;
        }
        String auth = original.getRawAuthority();
        int colon = auth.lastIndexOf(':');
        String rawHost = (colon > 0) ? auth.substring(0, colon) : auth;
        String portPart = (colon > 0) ? auth.substring(colon) : "";
        String ip = java.net.InetAddress.getByName(rawHost).getHostAddress();
        String path = original.getRawPath() != null ? original.getRawPath() : "";
        String query = original.getRawQuery() != null ? ("?" + original.getRawQuery()) : "";
        return URI.create(original.getScheme() + "://" + ip + portPart + path + query);
    }

    private static void sendJson(HttpExchange exchange, int statusCode, String json) throws IOException {
        byte[] bytes = json.getBytes(StandardCharsets.UTF_8);
        exchange.getResponseHeaders().set("Content-Type", "application/json; charset=utf-8");
        exchange.getResponseHeaders().set("Cache-Control", "no-store");
        exchange.sendResponseHeaders(statusCode, bytes.length);
        try (OutputStream os = exchange.getResponseBody()) {
            os.write(bytes);
        }
    }

    private static String envOrDefault(String name, String def) {
        String v = System.getenv(name);
        return (v != null && !v.isBlank()) ? v.trim() : def;
    }

    private static int parseIntEnv(String name, int def) {
        try {
            String v = System.getenv(name);
            if (v != null && !v.isBlank()) {
                return Math.max(200, Integer.parseInt(v.trim()));
            }
        } catch (NumberFormatException ignored) {
        }
        return def;
    }

    public static void main(String[] args) throws IOException {
        int port = parseIntEnv("PORT", 8081);
        new HealthServiceApp().start(port);
    }
}
