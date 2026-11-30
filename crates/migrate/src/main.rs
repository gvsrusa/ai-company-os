mod migrations;

#[tokio::main(flavor = "current_thread")]
async fn main() -> anyhow::Result<()> {
    migrations::run().await
}
