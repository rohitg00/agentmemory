#![no_std]

// SAFETY: the synchronous Node-API wrapper validates seven non-shared f32
// views of equal length. The six outputs are separate stack storage.
#[no_mangle]
pub unsafe extern "C" fn am_dot6(
    q: *const f32, len: usize,
    a: *const f32, b: *const f32, c: *const f32,
    d: *const f32, e: *const f32, f: *const f32,
    out: *mut [f64; 6],
) {
    let mut dots = [0.0; 6];
    for i in 0..len {
        let x = f64::from(*q.add(i));
        dots[0] += x * f64::from(*a.add(i));
        dots[1] += x * f64::from(*b.add(i));
        dots[2] += x * f64::from(*c.add(i));
        dots[3] += x * f64::from(*d.add(i));
        dots[4] += x * f64::from(*e.add(i));
        dots[5] += x * f64::from(*f.add(i));
    }
    *out = dots;
}
