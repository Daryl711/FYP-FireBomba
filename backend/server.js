const app = require('./src/app');
require("./src/jobs/cleanupJob");
require("./src/jobs/aggregationJob");

const PORT = process.env.PORT || 3000;
app.listen(PORT, "0.0.0.0", () => {
    console.info(`Backend server running on http://localhost:${PORT}`);
});
