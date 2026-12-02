package com.dmonster.health;

import java.net.URI;
import java.time.Instant;
import java.util.List;
import java.util.Objects;

/**
 * Evaluador puro de salud HTTP, validacion de destinos controlados y serializacion JSON.
 */
public final class HealthEvaluator {

    private HealthEvaluator() {
    }

    public record ServiceTarget(String name, URI uri, String expectedKeyword, boolean sendApiKey) {
    }

    public record ServiceCheckResult(String name, String status, int httpStatus, long latencyMs, String detail) {
        public boolean isUp() {
            return "UP".equals(status);
        }
    }

    public static boolean isAllowedConfiguredUri(String rawUrl) {
        if (rawUrl == null || rawUrl.isBlank()) {
            return false;
        }
        try {
            URI uri = URI.create(rawUrl.trim());
            String scheme = uri.getScheme() == null ? "" : uri.getScheme().toLowerCase();
            if (!"http".equals(scheme) && !"https".equals(scheme)) {
                return false;
            }
            if (uri.getUserInfo() != null) {
                return false;
            }
            String host = uri.getHost();
            if (host == null || host.isBlank()) {
                String auth = uri.getRawAuthority();
                if (auth == null || auth.isBlank() || auth.contains("@")) {
                    return false;
                }
                int colon = auth.lastIndexOf(':');
                String cand = (colon > 0) ? auth.substring(0, colon) : auth;
                return cand.matches("[a-zA-Z0-9._-]+");
            }
            return true;
        } catch (IllegalArgumentException ex) {
            return false;
        }
    }

    public static ServiceCheckResult evaluateHttpResponse(String serviceName, int httpStatus, String body, String expectedKeyword, long latencyMs) {
        if (httpStatus < 200 || httpStatus >= 300) {
            return new ServiceCheckResult(serviceName, "DOWN", httpStatus, Math.max(0L, latencyMs), "HTTP_" + httpStatus);
        }
        if (expectedKeyword != null && !expectedKeyword.isEmpty()) {
            String safeBody = body == null ? "" : body;
            if (!safeBody.contains(expectedKeyword)) {
                return new ServiceCheckResult(serviceName, "DOWN", httpStatus, Math.max(0L, latencyMs), "KEYWORD_MISSING");
            }
        }
        return new ServiceCheckResult(serviceName, "UP", httpStatus, Math.max(0L, latencyMs), "OK");
    }

    public static ServiceCheckResult failureResult(String serviceName, long latencyMs, Throwable error) {
        String msg = error == null || error.getClass().getSimpleName().isEmpty()
                ? "CONNECTION_ERROR"
                : error.getClass().getSimpleName();
        return new ServiceCheckResult(serviceName, "DOWN", 0, Math.max(0L, latencyMs), sanitize(msg));
    }

    public static String buildSelfHealthJson(long uptimeMs) {
        return "{"
                + "\"status\":\"UP\","
                + "\"service\":\"dmonster-health-java\","
                + "\"javaVersion\":\"" + escapeJson(System.getProperty("java.version", "17")) + "\","
                + "\"uptimeMs\":" + Math.max(0L, uptimeMs) + ","
                + "\"timestamp\":\"" + Instant.now().toString() + "\""
                + "}";
    }

    public static String buildServicesHealthJson(List<ServiceCheckResult> checks) {
        Objects.requireNonNull(checks, "checks");
        boolean allUp = !checks.isEmpty() && checks.stream().allMatch(ServiceCheckResult::isUp);
        long upCount = checks.stream().filter(ServiceCheckResult::isUp).count();

        StringBuilder sb = new StringBuilder();
        sb.append('{');
        sb.append("\"status\":\"").append(allUp ? "UP" : "DOWN").append("\",");
        sb.append("\"service\":\"dmonster-health-java\",");
        sb.append("\"timestamp\":\"").append(Instant.now().toString()).append("\",");
        sb.append("\"summary\":{\"total\":").append(checks.size()).append(",\"up\":").append(upCount).append(",\"down\":").append(checks.size() - upCount).append("},");
        sb.append("\"services\":[");
        for (int i = 0; i < checks.size(); i++) {
            ServiceCheckResult c = checks.get(i);
            if (i > 0) sb.append(',');
            sb.append('{')
              .append("\"name\":\"").append(escapeJson(c.name())).append("\",")
              .append("\"status\":\"").append(escapeJson(c.status())).append("\",")
              .append("\"httpStatus\":").append(c.httpStatus()).append(',')
              .append("\"latencyMs\":").append(c.latencyMs()).append(',')
              .append("\"detail\":\"").append(escapeJson(c.detail())).append('"')
              .append('}');
        }
        sb.append("]}");
        return sb.toString();
    }

    public static String formatLogJson(String level, String event, String result, long durationMs, String detail) {
        return "{"
                + "\"timestamp\":\"" + Instant.now().toString() + "\","
                + "\"nivel\":\"" + escapeJson(level) + "\","
                + "\"modulo\":\"dmonster-health-java\","
                + "\"evento\":\"" + escapeJson(event) + "\","
                + "\"resultado\":\"" + escapeJson(result) + "\","
                + "\"duracion_ms\":" + Math.max(0L, durationMs) + ","
                + "\"detalle\":\"" + escapeJson(sanitize(detail)) + "\""
                + "}";
    }

    private static String sanitize(String raw) {
        if (raw == null) return "";
        String cleaned = raw.replaceAll("eyJ[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{4,}", "[JWT_REDACTED]")
                            .replaceAll("sb_(?:secret|publishable)_[A-Za-z0-9_-]+", "[KEY_REDACTED]")
                            .replaceAll("[\\r\\n\\t]+", " ")
                            .trim();
        return cleaned.length() > 160 ? cleaned.substring(0, 157) + "..." : cleaned;
    }

    static String escapeJson(String s) {
        if (s == null) return "";
        StringBuilder out = new StringBuilder(s.length());
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            switch (c) {
                case '"' -> out.append("\\\"");
                case '\\' -> out.append("\\\\");
                case '\n' -> out.append("\\n");
                case '\r' -> out.append("\\r");
                case '\t' -> out.append("\\t");
                default -> {
                    if (c < 0x20) {
                        out.append(String.format("\\u%04x", (int) c));
                    } else {
                        out.append(c);
                    }
                }
            }
        }
        return out.toString();
    }
}
