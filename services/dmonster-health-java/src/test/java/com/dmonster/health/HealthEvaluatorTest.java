package com.dmonster.health;

import org.junit.jupiter.api.Test;

import java.net.ConnectException;
import java.util.List;

import static org.junit.jupiter.api.Assertions.*;

class HealthEvaluatorTest {

    @Test
    void evaluateHttpResponseMarksUpOn200WithKeyword() {
        var res = HealthEvaluator.evaluateHttpResponse("frontend", 200, "<title>D'Monster</title>", "D'Monster", 15);
        assertEquals("UP", res.status());
        assertEquals(200, res.httpStatus());
        assertEquals(15, res.latencyMs());
        assertTrue(res.isUp());
    }

    @Test
    void evaluateHttpResponseRejects401AndMissingKeyword() {
        var r401 = HealthEvaluator.evaluateHttpResponse("supabase_rest", 401, "{\"message\":\"Unauthorized\"}", "\"id\"", 12);
        assertEquals("DOWN", r401.status());
        assertEquals("HTTP_401", r401.detail());

        var rMissing = HealthEvaluator.evaluateHttpResponse("frontend", 200, "<html>Otra pagina</html>", "D'Monster", 10);
        assertEquals("DOWN", rMissing.status());
        assertEquals("KEYWORD_MISSING", rMissing.detail());
    }

    @Test
    void failureResultBuildsDownWithoutThrowing() {
        var fail = HealthEvaluator.failureResult("supabase_auth", 2500, new ConnectException("Connection refused"));
        assertEquals("DOWN", fail.status());
        assertEquals(0, fail.httpStatus());
        assertEquals("ConnectException", fail.detail());
        assertFalse(fail.isUp());
    }

    @Test
    void buildServicesHealthJsonReportsUpOrDownSummary() {
        var up = new HealthEvaluator.ServiceCheckResult("frontend", "UP", 200, 12, "OK");
        var down = new HealthEvaluator.ServiceCheckResult("supabase_rest", "DOWN", 503, 45, "HTTP_503");
        String json = HealthEvaluator.buildServicesHealthJson(List.of(up, down));

        assertTrue(json.contains("\"status\":\"DOWN\""));
        assertTrue(json.contains("\"total\":2,\"up\":1,\"down\":1"));
        assertTrue(json.contains("\"name\":\"frontend\""));
        assertTrue(json.contains("\"name\":\"supabase_rest\""));
    }

    @Test
    void isAllowedConfiguredUriBlocksInvalidOrCredentialUrls() {
        assertTrue(HealthEvaluator.isAllowedConfiguredUri("http://supabase_kong_dmonster-local:8000/rest/v1/productos"));
        assertFalse(HealthEvaluator.isAllowedConfiguredUri("file:///etc/passwd"));
        assertFalse(HealthEvaluator.isAllowedConfiguredUri("http://user:pass@localhost:8080"));
        assertFalse(HealthEvaluator.isAllowedConfiguredUri("not a url"));
    }

    @Test
    void formatLogJsonRedactsJwtAndKeys() {
        String log = HealthEvaluator.formatLogJson("ERROR", "probe", "error_tecnico", 10,
                "Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3OCJ9.sig_123456 sb_secret_abc123");
        assertFalse(log.contains("eyJhbGciOiJIUzI1NiJ9"));
        assertFalse(log.contains("sb_secret_abc123"));
        assertTrue(log.contains("[JWT_REDACTED]"));
        assertTrue(log.contains("[KEY_REDACTED]"));
    }
}
