use std::sync::mpsc;

use super::*;

#[test]
fn wait_does_not_restart_the_budget_of_an_active_check() {
    let deadline = Duration::from_secs(30);
    let submitted = Instant::now().checked_sub(deadline).expect("representable enqueue time");
    let shared = Arc::new(Shared {
        state: Mutex::new(State {
            clients: BTreeMap::from([(
                1,
                ClientState {
                    revision: 1,
                    submitted: Some(submitted),
                    active: Some(Arc::new(AtomicBool::new(false))),
                    ..ClientState::default()
                },
            )]),
            ..State::default()
        }),
        wake: Condvar::new(),
        deadline,
    });
    let mut client = CheckClient { shared: Arc::clone(&shared), id: 1 };
    let (send, receive) = mpsc::sync_channel(1);
    let waiter = thread::spawn(move || send.send(client.wait()).expect("wait result"));
    let result = receive.recv_timeout(Duration::from_secs(2));
    if result.is_err() {
        // Release the simulated stalled phase even if the assertion would fail.
        if let Some(client) = lock(&shared).clients.get_mut(&1) {
            client.cancel();
        }
        shared.wake.notify_all();
    }
    waiter.join().expect("joined waiter");
    assert_eq!(
        result.expect("expired submission did not wait for another budget"),
        Err(CheckError::Timeout)
    );
}
